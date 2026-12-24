// 草稿管理领域视图（输出契约 v2 防腐层）：白名单投影，丢弃原始图片 URL、凭据与未登记字段。
import { toFiniteNumber, toLocalDateTime, yuanFromFen } from '../../infra/units.js';
import { text } from './_shared.js';

export const DRAFT_TITLE_MAX_WIDTH = 60;

export const DRAFT_LIST_ITEM_FIELDS = Object.freeze([
  'goods_id', 'goods_commit_id', 'goods_name', 'title_width',
  'check_status', 'cat_id', 'updated_at', 'reject_comment',
]);

export const DRAFT_DETAIL_SKU_FIELDS = Object.freeze([
  'sku_id', 'spec', 'group_price_yuan', 'single_price_yuan', 'stock',
]);

export function measureDraftTitleWidth(title) {
  let width = 0;
  for (const ch of String(title ?? '')) {
    width += ch.codePointAt(0) <= 0x7f ? 1 : 2;
  }
  return width;
}

function skuSpecText(spec) {
  if (typeof spec === 'string') return text(spec);
  if (!Array.isArray(spec)) return null;
  const parts = spec
    .map((entry) => {
      if (typeof entry === 'string') return entry.trim();
      const val = entry?.spec_name ?? entry?.spec_value ?? entry?.name ?? entry?.value ?? '';
      return String(val).trim();
    })
    .filter(Boolean);
  return parts.length > 0 ? parts.join(' / ') : null;
}

function toDraftListItem(item) {
  const goodsName = text(item?.goods_name);
  return {
    goods_id: text(item?.goods_id),
    goods_commit_id: text(item?.goods_commit_id),
    goods_name: goodsName,
    title_width: goodsName === null ? 0 : measureDraftTitleWidth(goodsName),
    check_status: toFiniteNumber(item?.check_status),
    cat_id: text(item?.cat_id),
    updated_at: toLocalDateTime(item?.updated_at),
    reject_comment: text(item?.reject_comment),
  };
}

export function toDraftListView({ drafts = [], total = 0, mallId = null, filteredGoodsId = null } = {}) {
  const items = drafts.map(toDraftListItem);
  const filterNote = filteredGoodsId ? `（按商品 ${filteredGoodsId} 筛选）` : '';
  const headline = [`草稿箱${filterNote}共 ${toFiniteNumber(total) ?? items.length} 条，本页 ${items.length} 条`];
  return {
    headline,
    items,
    total: toFiniteNumber(total) ?? items.length,
    mall_id: mallId,
  };
}

function toDraftSkuView(sku) {
  const stockRaw = sku?.quantity_delta ?? sku?.quantity;
  return {
    sku_id: text(sku?.id ?? sku?.sku_id),
    spec: skuSpecText(sku?.spec),
    group_price_yuan: yuanFromFen(sku?.multi_price),
    single_price_yuan: yuanFromFen(sku?.price),
    stock: toFiniteNumber(stockRaw),
  };
}

export function toDraftDetailView({
  goodsId,
  goodsCommitId,
  detail = {},
  decorationFloorCount = null,
  mallId = null,
} = {}) {
  const goodsName = text(detail?.goods_name);
  const titleWidth = goodsName === null ? 0 : measureDraftTitleWidth(goodsName);
  const galleries = Array.isArray(detail?.galleries)
    ? detail.galleries
    : (Array.isArray(detail?.gallery) ? detail.gallery : []);
  const skus = Array.isArray(detail?.sku)
    ? detail.sku.map(toDraftSkuView)
    : (Array.isArray(detail?.skus) ? detail.skus.map(toDraftSkuView) : []);
  const catId = text(detail?.cat_id);
  const headline = [
    `草稿 ${goodsId}（commit ${goodsCommitId}）：标题宽度 ${titleWidth}/${DRAFT_TITLE_MAX_WIDTH}`,
    `SKU ${skus.length} 个，图片 ${galleries.length} 张，装修楼层 ${decorationFloorCount ?? '未获取'}`,
  ];
  return {
    headline,
    goods_id: text(goodsId),
    goods_commit_id: text(goodsCommitId),
    goods_name: goodsName,
    title_width: titleWidth,
    title_limit: DRAFT_TITLE_MAX_WIDTH,
    check_status: toFiniteNumber(detail?.check_status),
    cat_id: catId,
    cost_template_id: text(detail?.cost_template_id),
    gallery_count: galleries.length,
    decoration_floor_count: decorationFloorCount,
    sku_count: skus.length,
    two_pieces_discount: toFiniteNumber(detail?.two_pieces_discount),
    size_spec_id: text(detail?.size_spec_id),
    skus,
    mall_id: mallId,
  };
}

export function toDraftSubmitView({
  goodsId,
  goodsCommitId,
  goodsName,
  titleWidth,
  dryRun,
  submit = null,
  mallId = null,
} = {}) {
  const headline = dryRun
    ? [`预演：草稿 ${goodsId}（commit ${goodsCommitId}）将提交发布，未提交`, `标题宽度 ${titleWidth}/${DRAFT_TITLE_MAX_WIDTH}`]
    : [`已提交草稿 ${goodsId}（commit ${goodsCommitId}）发布`];
  return {
    headline,
    goods_id: text(goodsId),
    goods_commit_id: text(goodsCommitId),
    goods_name: text(goodsName),
    title_width: titleWidth,
    title_limit: DRAFT_TITLE_MAX_WIDTH,
    dry_run: Boolean(dryRun),
    ...(dryRun ? {} : { result: { success: submit?.success === true } }),
    mall_id: mallId,
  };
}

export function toDraftDeleteView({
  goodsId,
  goodsCommitId,
  goodsName,
  dryRun,
  deleted = null,
  mallId = null,
} = {}) {
  const headline = dryRun
    ? [`预演：草稿 ${goodsId}（commit ${goodsCommitId}）将被删除，未执行`]
    : [`已删除草稿 ${goodsId}（commit ${goodsCommitId}）`];
  return {
    headline,
    goods_id: text(goodsId),
    goods_commit_id: text(goodsCommitId),
    goods_name: text(goodsName),
    dry_run: Boolean(dryRun),
    ...(dryRun ? {} : { result: { success: deleted?.success === true, commit_deleted: deleted?.commit_deleted ?? null } }),
    mall_id: mallId,
  };
}

export function toDraftUpdateView({
  goodsId,
  goodsCommitId,
  goodsName,
  titleWidth,
  costTemplateId,
  changedFields = [],
  dryRun,
  verified = null,
  mallId = null,
} = {}) {
  const summary = changedFields.join('、');
  const headline = dryRun
    ? [`预演：草稿 ${goodsId}（commit ${goodsCommitId}）将修改 ${summary}，未提交`]
    : [`已更新草稿 ${goodsId}（commit ${goodsCommitId}）：${summary}`];
  return {
    headline,
    goods_id: text(goodsId),
    goods_commit_id: text(goodsCommitId),
    goods_name: text(goodsName),
    title_width: titleWidth,
    title_limit: DRAFT_TITLE_MAX_WIDTH,
    cost_template_id: text(costTemplateId),
    changed_fields: [...changedFields],
    dry_run: Boolean(dryRun),
    ...(dryRun ? {} : { result: { success: true, verified: Boolean(verified?.ok), sku_count: verified?.skuCount ?? null } }),
    mall_id: mallId,
  };
}
