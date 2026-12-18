import { listMalls } from '../adapter/mall-reader.js';
import { text } from './views/_shared.js';

export const SHOP_VIEW_FIELDS = Object.freeze(['mall_id', 'name', 'is_current']);

// 记录可能已由 normalizeMallRecord 归一（id/name），也兼容上游别名；is_current 以当前店铺 ID 为准
function toShopView(record, activeId) {
  const mallId = text(record?.id ?? record?.mall_id ?? record?.mallId);
  return {
    mall_id: mallId,
    name: text(record?.name ?? record?.mall_name ?? record?.mallName),
    is_current: activeId != null && mallId === String(activeId),
  };
}

// 店铺名缺失时只陈述 ID，不拼接占位名
function describeCurrent(mallId, name) {
  if (!mallId) return '未能识别当前店铺';
  return name ? `当前店铺：${name}（${mallId}）` : `当前店铺 ID ${mallId}（未获取到店铺名）`;
}

export function toShopListView(records, activeId) {
  const items = (Array.isArray(records) ? records : []).map((record) => toShopView(record, activeId));
  const current = items.find((item) => item.is_current);
  return {
    headline: [`共 ${items.length} 个店铺；${describeCurrent(current?.mall_id, current?.name)}`],
    items,
    total: items.length,
  };
}

// shops.list：优先使用 runner 已解析的店铺列表，缺失时再读取
export async function getShopListView(ctx) {
  const cached = ctx.mallCtx?.malls;
  const records = Array.isArray(cached) && cached.length > 0
    ? cached
    : await (ctx.runtime?.ports?.mall?.listMalls
      ? ctx.runtime.ports.mall.listMalls(ctx.page)
      : listMalls(ctx.page));
  return toShopListView(records, ctx.mallCtx?.activeId ?? null);
}
