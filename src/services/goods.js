import { runEndpoint } from '../adapter/run-endpoint.js';
import {
  GOODS_LIST,
  GOODS_UPDATE_STATUS,
  GOODS_UPDATE_PRICE,
  GOODS_UPDATE_STOCK,
  GOODS_UPDATE_TITLE,
} from '../adapter/endpoints/goods.js';
import { PddCliError, ExitCodes } from '../infra/errors.js';
import { parseYuanToFen, toFiniteNumber, toNonNegativeNumber } from '../infra/units.js';
import { toGoodsStockView, toGoodsView, toGoodsWithSkusView } from './views/goods.js';
import { mallIdOf } from './views/_shared.js';

const DEFAULT_LOW_STOCK_THRESHOLD = 10;
const DEFAULT_LIST_PAGE_SIZE = 10;
const DEFAULT_LOW_STOCK_PAGE_SIZE = 50;

export function isLowStock(goods, threshold = DEFAULT_LOW_STOCK_THRESHOLD) {
  const qty = toFiniteNumber(goods?.quantity);
  if (qty === null) return false;
  return qty <= threshold;
}

export function readGoodsId(raw) {
  const id = raw?.goods_id ?? raw?.goodsId ?? raw?.id;
  if (typeof id === 'number' && Number.isFinite(id) && id > 0) return String(id);
  if (typeof id === 'string' && id.trim() && id.trim() !== '0') return id.trim();
  return null;
}

export function normalizeGoodsName(name) {
  return String(name ?? '').trim().normalize('NFKC');
}

export function readSoldQuantity30d(raw) {
  const value = raw?.sold_quantity_30d ?? raw?.sold_quantity_for_thirty_days;
  return toNonNegativeNumber(value);
}

export function goodsScanQuality(input = {}) {
  const {
    goods,
    goodsTotal,
    goodsScanTruncated = false,
    goodsScanRateLimited = false,
  } = input;
  const hasGoods = Array.isArray(goods);
  const goodsIncomplete = goodsScanTruncated || goodsScanRateLimited
    || (Number.isFinite(goodsTotal) && goodsTotal > (goods?.length ?? 0));
  return {
    goods_complete: hasGoods && !goodsIncomplete,
    goods_truncated: goodsScanTruncated,
    goods_ratelimited: goodsScanRateLimited,
    sales_complete: hasGoods && goods.every((item) => readSoldQuantity30d(item) !== null),
  };
}

export function summarizeStockCounts(goods) {
  const quantities = goods.map((item) => toFiniteNumber(item?.quantity));
  if (quantities.includes(null)) {
    return {
      out_of_stock_count: null,
      low_stock_count: null,
      low_stock_threshold: DEFAULT_LOW_STOCK_THRESHOLD,
    };
  }
  return {
    out_of_stock_count: quantities.filter((qty) => qty <= 0).length,
    low_stock_count: quantities.filter((qty) => qty > 0 && qty <= DEFAULT_LOW_STOCK_THRESHOLD).length,
    low_stock_threshold: DEFAULT_LOW_STOCK_THRESHOLD,
  };
}

function toOnSale(value) {
  if (value === true || value === 1 || value === '1') return true;
  if (value === false || value === 0 || value === '0') return false;
  return null;
}

function toSkuRecord(sku) {
  return {
    sku_id: sku?.skuId ?? null,
    spec: sku?.spec ?? null,
    out_sku_sn: sku?.outSkuSn ?? sku?.out_sku_sn ?? null,
    quantity: sku?.skuQuantity ?? null,
    on_sale: toOnSale(sku?.isOnsale),
  };
}

function toGoodsRecord(g) {
  return {
    goods_id: g.goods_id ?? g.goodsId ?? g.id ?? null,
    goods_name: g.goods_name ?? g.goodsName ?? '',
    quantity: toFiniteNumber(g.quantity),
    sku_price: g.sku_price ?? g.skuPrice ?? null,
    sku_group_price: g.sku_group_price ?? g.skuGroupPrice ?? null,
    origin_sku_group_price: g.origin_sku_group_price ?? null,
    promotion: g.promotion ?? g.promotion_goods ?? null,
    out_goods_sn: g.out_goods_sn ?? null,
    sold_quantity: toNonNegativeNumber(g.sold_quantity),
    sold_quantity_30d: toNonNegativeNumber(g.sold_quantity_for_thirty_days),
    fav_count: toNonNegativeNumber(g.fav_cnt),
    cost_template_id: g.costTemplateId ?? null,
    created_at: g.created_at ?? null,
    updated_at: g.updated_at ?? null,
    mall_id: g.mall_id ?? g.mallId ?? null,
    skus: Array.isArray(g.sku_list) ? g.sku_list.map(toSkuRecord) : null,
  };
}

export async function listGoods(page, params = {}, ctx = {}) {
  const result = await runEndpoint(page, GOODS_LIST, params, ctx);
  const goods = Array.isArray(result?.goods) ? result.goods.map(toGoodsRecord) : [];
  return {
    total: toFiniteNumber(result?.total),
    goods,
    sessionId: result?.sessionId ?? null,
    raw: result?.raw ?? null,
  };
}

const POSITIVE_INT_TEXT = /^[1-9]\d*$/;
const YUAN_HINT = '单位为元，例如 29.9';

function invalidGoodsId(goodsId) {
  return usageError(`goods_id 必须为正整数，收到: ${goodsId}`, '可用 pdd goods list 获取有效 goods_id');
}

function unsafeGoodsId(goodsId) {
  return usageError(`goods_id 超出安全整数范围，收到: ${goodsId}`, '请确认商品 ID 未超出 JS 安全整数上限');
}

export function validateGoodsId(goodsId) {
  if (goodsId == null || goodsId === '') {
    throw usageError('goods_id 不能为空', '请通过 --goods-id 指定商品 ID，可用 pdd goods list 查看');
  }
  if (typeof goodsId === 'number') {
    if (Number.isSafeInteger(goodsId) && goodsId > 0) return goodsId;
    throw Number.isInteger(goodsId) && goodsId > Number.MAX_SAFE_INTEGER
      ? unsafeGoodsId(goodsId)
      : invalidGoodsId(goodsId);
  }
  if (typeof goodsId !== 'string') throw invalidGoodsId(goodsId);
  const text = goodsId.trim();
  if (!POSITIVE_INT_TEXT.test(text)) throw invalidGoodsId(goodsId);
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw unsafeGoodsId(goodsId);
  return parsed;
}

export function validateSkuId(skuId, { allowNumber = false } = {}) {
  if (typeof skuId === 'string') {
    const text = skuId.trim();
    if (!POSITIVE_INT_TEXT.test(text)) {
      throw usageError(`sku_id 必须为正整数字符串，收到: ${skuId}`, '请传入正整数字符串形式的 sku_id（大整数请加引号）');
    }
    return text;
  }
  if (allowNumber && typeof skuId === 'number') {
    if (!Number.isInteger(skuId) || skuId <= 0) {
      throw usageError(`sku_id 必须为正整数，收到: ${skuId}`, '请传入正整数字符串形式的 sku_id（大整数请加引号）');
    }
    if (!Number.isSafeInteger(skuId)) {
      throw usageError(
        `sku_id 超出安全整数范围，收到: ${skuId}`,
        '请以字符串形式传入 sku_id（例如 "123456789012345678"）',
      );
    }
    return String(skuId);
  }
  throw usageError(`sku_id 必须为正整数字符串，收到: ${skuId}`, '请传入正整数字符串形式的 sku_id（大整数请加引号）');
}

export function usageError(message, hint) {
  return new PddCliError({ code: 'E_USAGE', message, ...(hint ? { hint } : {}), exitCode: ExitCodes.USAGE });
}

function validateStatus(value) {
  if (value !== 'onsale' && value !== 'offline') {
    throw usageError(`status 必须为 onsale 或 offline，收到: ${value}`);
  }
  return value;
}

export function validatePositiveYuanField(fieldName, value) {
  const fen = parseYuanToFen(value);
  if (fen === null || fen <= 0) {
    throw usageError(`${fieldName} 必须为大于 0、最多 2 位小数的金额（元），收到: ${value}`, YUAN_HINT);
  }
  return fen;
}

function validatePriceYuan(value) {
  return validatePositiveYuanField('price_yuan', value);
}

export function validatePriceUpdateInput({ goodsId, skus, marketPriceYuan } = {}) {
  const id = validateGoodsId(goodsId);
  if (!Array.isArray(skus) || skus.length === 0) {
    throw usageError('改价至少需要 1 个 SKU');
  }
  const seenSkuIds = new Set();
  const normalizedSkus = [];
  let maxSingleFen = 0;

  for (const entry of skus) {
    const skuId = validateSkuId(entry?.sku_id);
    if (seenSkuIds.has(skuId)) {
      throw usageError(`商品 ${id} 存在重复的 sku_id: ${skuId}`, '同一商品下每个 sku_id 只能提交一次');
    }
    seenSkuIds.add(skuId);
    const groupFen = validatePositiveYuanField('price_yuan', entry?.price_yuan);
    const singleFen = validatePositiveYuanField('single_price_yuan', entry?.single_price_yuan);
    if (singleFen - groupFen < 100) {
      throw usageError(
        `商品 ${id}（SKU ${skuId}）的 single_price_yuan 必须至少比 price_yuan 高 1.00 元`,
        '请确认拼单价（price_yuan）与单买价（single_price_yuan）满足 single >= group + 1.00',
      );
    }
    if (singleFen > maxSingleFen) maxSingleFen = singleFen;
    normalizedSkus.push({ sku_id: skuId, group_fen: groupFen, single_fen: singleFen });
  }

  let marketFen = null;
  if (marketPriceYuan !== undefined && marketPriceYuan !== null) {
    marketFen = validatePositiveYuanField('market_price_yuan', marketPriceYuan);
    if (marketFen <= maxSingleFen) {
      throw usageError(
        `商品 ${id} 的 market_price_yuan 必须严格高于该商品最高 single_price_yuan`,
        '请手动调高 market_price_yuan，或省略该字段（仅当新单买价低于原参考价时可用）',
      );
    }
  }

  return { goods_id: id, skus: normalizedSkus, market_fen: marketFen };
}

function validateStock(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) {
    throw usageError(`quantity 必须为非负整数，收到: ${value}`);
  }
  return n;
}

function validateTitle(value) {
  const s = String(value ?? '').trim();
  if (s.length === 0 || s.length > 120) {
    throw usageError(`title 长度须在 1-120 字符之间，当前: ${s.length}`);
  }
  return s;
}

const WRITE_VALIDATORS = {
  status: validateStatus,
  price_yuan: validatePriceYuan,
  stock: validateStock,
  title: validateTitle,
};

export function validateWriteValue(field, value) {
  const validate = Object.hasOwn(WRITE_VALIDATORS, field) ? WRITE_VALIDATORS[field] : null;
  if (!validate) throw usageError(`未知的写入字段: ${field}`);
  return validate(value);
}

export async function updateGoodsStatus(page, goodsId, status, ctx = {}) {
  const id = validateGoodsId(goodsId);
  validateWriteValue('status', status);
  return runEndpoint(page, GOODS_UPDATE_STATUS, { goods_id: id, status }, ctx);
}

export async function submitGoodsPricePlan(page, plan, ctx = {}) {
  const params = {
    goods_id: plan.goods_id,
    sku_info_list: plan.skus.map((sku) => ({
      sku_id: sku.sku_id,
      price: sku.single_fen,
      multi_price: sku.group_fen,
    })),
    ...(plan.market_fen !== null ? { market_price: plan.market_fen } : {}),
  };
  return runEndpoint(page, GOODS_UPDATE_PRICE, params, ctx);
}

export async function updateGoodsPrice(page, goodsId, priceSpec, ctx = {}) {
  const plan = validatePriceUpdateInput({
    goodsId,
    skus: priceSpec?.skus,
    marketPriceYuan: priceSpec?.market_price_yuan,
  });
  return submitGoodsPricePlan(page, plan, ctx);
}

export async function updateGoodsStock(page, goodsId, quantity, ctx = {}) {
  const id = validateGoodsId(goodsId);
  const q = validateWriteValue('stock', quantity);
  return runEndpoint(page, GOODS_UPDATE_STOCK, { goods_id: id, quantity: q, sku_id: ctx.config?.skuId ?? null }, ctx);
}

export async function updateGoodsTitle(page, goodsId, title, ctx = {}) {
  const id = validateGoodsId(goodsId);
  const t = validateWriteValue('title', title);
  return runEndpoint(page, GOODS_UPDATE_TITLE, { goods_id: id, title: t }, ctx);
}

function pageLabel(pageNumber) {
  return pageNumber > 1 ? `第 ${pageNumber} 页` : '本页';
}

function goodsListScope(params) {
  const base = params.status === 'offline' ? '已下架' : '在售';
  const filters = [];
  if (Array.isArray(params.goodsIds) && params.goodsIds.length > 0) filters.push('商品 ID');
  if (typeof params.keyword === 'string' && params.keyword.trim() !== '') filters.push('关键词');
  return filters.length > 0 ? `${base}（按${filters.join('、')}筛选）` : base;
}

function goodsListHeadline(params, total, items) {
  const scope = goodsListScope(params);
  if (total === 0 && items.length === 0) return [`${scope}商品共 0 件`];
  const label = pageLabel(params.page ?? 1);
  const catalog = total === null ? `${scope}商品总数未获取` : `${scope}商品共 ${total} 件`;
  const headline = [`${catalog}，${label} ${items.length} 件`];
  const soldOut = items.filter((item) => item.quantity === 0).length;
  if (soldOut > 0) headline.push(`${label}库存为 0 的商品 ${soldOut} 件`);
  if (params.withSkus && items.length > 0) {
    const skuCount = items.reduce((sum, item) => sum + (item.skus?.length ?? 0), 0);
    const skuUnavailable = items.filter((item) => item.skus === null).length;
    headline.push(
      skuUnavailable > 0
        ? `${label}规格共 ${skuCount} 个，规格数据缺失的商品 ${skuUnavailable} 件`
        : `${label}规格共 ${skuCount} 个`,
    );
  }
  return headline;
}

function resolveLowStockThreshold(lowStock) {
  return lowStock === true ? DEFAULT_LOW_STOCK_THRESHOLD : lowStock;
}

function normalizeGoodsListFilters({ goodsIds, keyword }) {
  const out = {};
  if (goodsIds !== undefined) {
    if (!Array.isArray(goodsIds) || goodsIds.some((id) => !/^[1-9]\d*$/.test(String(id).trim()))) {
      throw usageError('goodsIds 必须为正整数商品 ID 数组');
    }
    const normalized = [...new Set(goodsIds.map((id) => String(id).trim()))];
    if (normalized.length > 0) out.goodsIds = normalized;
  }
  if (keyword !== undefined) {
    const text = typeof keyword === 'string' ? keyword.trim() : '';
    if (!text) throw usageError('keyword 必须为非空字符串');
    out.keyword = text;
  }
  return out;
}

export async function getGoodsListView(page, params = {}, ctx = {}) {
  const { page: pageNum, size, status, goodsIds, keyword, withSkus, lowStock } = params;
  const filters = normalizeGoodsListFilters({ goodsIds, keyword });
  if (lowStock !== undefined && lowStock !== false) {
    const threshold = resolveLowStockThreshold(lowStock);
    return buildGoodsLowStockView(
      page,
      { page: pageNum, size: size ?? DEFAULT_LOW_STOCK_PAGE_SIZE, status, ...filters },
      threshold,
      ctx,
    );
  }
  const expandSkus = Boolean(withSkus);
  const query = { page: pageNum, size: size ?? DEFAULT_LIST_PAGE_SIZE, status, ...filters };
  const result = await listGoods(page, query, ctx);
  const items = result.goods.map(expandSkus ? toGoodsWithSkusView : toGoodsView);
  return {
    headline: goodsListHeadline({ ...query, withSkus: expandSkus }, result.total, items),
    items,
    total: result.total,
    mall_id: mallIdOf(ctx),
  };
}

function stockHeadline(params, view) {
  const scope = goodsListScope(params);
  const label = pageLabel(params.page ?? 1);
  const { items, threshold } = view;
  const soldOut = items.filter((item) => item.quantity !== null && item.quantity <= 0).length;
  const catalog = view.total === null ? `${scope}总数未获取` : `${scope}共 ${view.total} 件`;
  const lowSkus = items.flatMap((item) => item.skus ?? []).filter((sku) => sku.low_stock);
  const soldOutSkus = lowSkus.filter((sku) => sku.quantity <= 0).length;
  const skuTriggered = items.length - view.low_stock_count;
  const headline = [
    `${label}扫描 ${view.scanned_count} 件商品（${catalog}）`,
    `库存不高于 ${threshold} 的商品 ${view.low_stock_count} 件（其中缺货 ${soldOut} 件）`,
    `库存不高于 ${threshold} 的在售规格 ${lowSkus.length} 个（其中缺货 ${soldOutSkus} 个），`
      + `总库存高于 ${threshold} 或缺失、因规格库存进入告警的商品 ${skuTriggered} 件`,
  ];
  const skuUnavailable = items.filter((item) => item.skus === null).length;
  if (skuUnavailable > 0) headline.push(`规格数据缺失的告警商品 ${skuUnavailable} 件`);
  return headline;
}

function isLowStockSku(sku, threshold) {
  return sku.on_sale === true && sku.quantity !== null && sku.quantity <= threshold;
}

function withSkuLowStock(record, threshold) {
  if (!Array.isArray(record.skus)) return { ...record, low_stock_sku_count: null };
  const skus = record.skus.map((sku) => ({ ...sku, low_stock: isLowStockSku(sku, threshold) }));
  return { ...record, skus, low_stock_sku_count: skus.filter((sku) => sku.low_stock).length };
}

async function buildGoodsLowStockView(page, params, threshold, ctx = {}) {
  const base = await listGoods(page, params, ctx);
  const alerted = base.goods
    .map((g) => withSkuLowStock(g, threshold))
    .filter((g) => isLowStock(g, threshold) || g.low_stock_sku_count > 0);
  const view = {
    items: alerted.map(toGoodsStockView),
    total: base.total,
    scanned_count: base.goods.length,
    threshold,
    low_stock_count: alerted.filter((g) => isLowStock(g, threshold)).length,
    mall_id: mallIdOf(ctx),
  };
  return { headline: stockHeadline(params, view), ...view };
}
