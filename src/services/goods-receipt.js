import { runEndpoint } from '../adapter/run-endpoint.js';
import { GOODS_PRICE_EXPAND, GOODS_PRICE_LIST, GOODS_PRICE_MAX_PAGE_SIZE } from '../adapter/endpoints/goods-price.js';
import { settleAll, throwIfAborted } from '../infra/abort.js';
import { usageError } from './goods.js';
import {
  DEFAULT_RECEIPT_CALIBER, RECEIPT_CALIBERS, describeReceiptCalibers, toGoodsReceiptView,
} from './views/goods-receipt.js';

const EXPAND_CONCURRENCY = 3;

function resolveCaliber(name) {
  if (!Object.hasOwn(RECEIPT_CALIBERS, name)) throw usageError(`未知口径：${name}`, `可选：${describeReceiptCalibers()}`);
  return RECEIPT_CALIBERS[name];
}

function selectScenes(goodsId, sku, caliber, warnings) {
  const scenes = sku.calculate_price_detail_list;
  const find = (value) => scenes.find((scene) => scene.consult_price_scene === value) ?? null;
  const ignored = scenes.map((scene) => scene.consult_price_scene)
    .filter((value) => value !== caliber.single && value !== caliber.multi);
  const where = { goods_id: goodsId, sku_id: sku.sku_id };
  if (ignored.length > 0) {
    warnings.push({ code: 'receipt_scene_ignored', ...where, scenes: ignored,
      message: `平台返回了不属于${caliber.label}口径的场景，已忽略` });
  }
  const single = find(caliber.single);
  if (!single) {
    warnings.push({ code: 'receipt_single_missing', ...where, message: '平台未返回单件场景，single 为 null' });
  }
  return { ...sku, single, multi: find(caliber.multi) };
}

function warnIncomplete(item, skus, warnings) {
  const expected = item.sku_promo_list.length + item.remain_sku_num;
  if (skus.length >= expected) return;
  warnings.push({ code: 'receipt_sku_incomplete', goods_id: item.goods_id, expected, actual: skus.length,
    message: `补全后 SKU 数 ${skus.length} 少于平台报告的 ${expected} 个` });
}

async function expandSkus(ctx, item, caliber, warnings) {
  if (item.remain_sku_num === 0) return item.sku_promo_list;
  const exposedSkuIds = item.sku_promo_list.map((sku) => sku.sku_id);
  const expanded = await runEndpoint(ctx.page, GOODS_PRICE_EXPAND,
    { goods_id: item.goods_id, scenes: caliber, exposedSkuIds }, ctx);
  const seen = new Set(exposedSkuIds);
  const extra = expanded.sku_promo_list.filter((sku) => !seen.has(sku.sku_id) && seen.add(sku.sku_id));
  const skus = [...item.sku_promo_list, ...extra];
  warnIncomplete(item, skus, warnings);
  return skus;
}

async function mapBounded(items, concurrency, worker, signal) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  let failed = false;
  const runWorker = async () => {
    while (!failed) {
      throwIfAborted(signal);
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await settleAll(Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker()));
  return results;
}

export async function getGoodsReceiptView(ctx, { goodsIds = [], page = 1, size = GOODS_PRICE_MAX_PAGE_SIZE,
  caliber: caliberName = DEFAULT_RECEIPT_CALIBER } = {}) {
  const caliber = resolveCaliber(caliberName);
  const result = await runEndpoint(ctx.page, GOODS_PRICE_LIST, { page, size, goodsIds, scenes: caliber }, ctx);
  const expandedByIndex = new Map();
  const expandable = result.goods
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.remain_sku_num > 0);
  const expandedEntries = await mapBounded(
    expandable,
    EXPAND_CONCURRENCY,
    async ({ item }) => {
      const itemWarnings = [];
      const skus = await expandSkus(ctx, item, caliber, itemWarnings);
      return { skus, itemWarnings };
    },
    ctx?.signal,
  );
  expandable.forEach(({ index }, pos) => expandedByIndex.set(index, expandedEntries[pos]));

  const warnings = [];
  const goods = result.goods.map((item, index) => {
    const expanded = expandedByIndex.get(index);
    if (expanded) warnings.push(...expanded.itemWarnings);
    const skus = expanded ? expanded.skus : item.sku_promo_list;
    return { ...item, skus: skus.map((sku) => selectScenes(item.goods_id, sku, caliber, warnings)) };
  });
  const data = toGoodsReceiptView(goods, { total: result.total, page, size, caliberLabel: caliber.label, goodsIds });
  const xhrCount = 1 + expandable.length;
  return { data, meta: { xhr_count: xhrCount }, warnings };
}
