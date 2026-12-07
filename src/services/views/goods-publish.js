// 上货结果视图（输出契约 v2）：live 与 fixture 两条流程的结果统一投影为同一形状。
import { labelOf, parseYuanToFen, yuanFromFen } from '../../infra/units.js';
import { text, toFiniteNumber, yuanText } from './_shared.js';

const PUBLISH_STATUS_LABEL = Object.freeze({ draft: '草稿', submitted: '已提交' });

export const PUBLISH_VIEW_FIELDS = Object.freeze([
  'headline', 'goods_id', 'goods_commit_id', 'source_goods_id', 'status', 'cost_template_id',
  'source_title', 'category_path', 'property_mapping', 'sku_preview_count', 'image_transform_enabled',
  'mall_id',
]);

export const SOURCE_FETCH_VIEW_FIELDS = Object.freeze([
  'headline', 'source_goods_id', 'source_title', 'cat_id_1', 'cat_id_2', 'cat_id_3',
  'cache_hit', 'cached', 'sku_dimension_count', 'sku_count', 'property_count',
  'carousel_count', 'detail_image_count', 'min_group_price_yuan', 'max_group_price_yuan',
  'reference_price_yuan', 'exported_file',
]);

function toPropertyMapping(mapping) {
  if (!mapping || typeof mapping !== 'object') return null;
  return {
    mapped_count: toFiniteNumber(mapping.mapped_count),
    skipped_count: toFiniteNumber(mapping.skipped_count),
  };
}

function publishHeadline(view) {
  const source = view.source_goods_id ? `（来源商品 ${view.source_goods_id}）` : '';
  const first = view.status === PUBLISH_STATUS_LABEL.submitted
    ? `已提交发布：商品 ${view.goods_id}${source}`
    : `已保存草稿：商品 ${view.goods_id}${source}，未提交发布`;
  const category = view.category_path ? `，类目 ${view.category_path}` : '';
  const headline = [first, `运费模板 ${view.cost_template_id ?? '未记录'}${category}`];
  const mapping = view.property_mapping;
  if (mapping) headline.push(`属性映射 ${mapping.mapped_count} 项，跳过 ${mapping.skipped_count} 项`);
  return headline;
}

// result：services/goods-publish.js 内部流程返回（不含 warnings）；缺失项输出 null。
// 提交失败会在内部流程抛错，故「已提交」即代表提交成功，不再回显 submit 结果。
export function toPublishView(result, { sourceGoodsId = null, mallId = null } = {}) {
  const view = {
    goods_id: text(result?.goods_id),
    goods_commit_id: text(result?.goods_commit_id),
    source_goods_id: text(result?.source_goods_id ?? sourceGoodsId),
    status: labelOf(PUBLISH_STATUS_LABEL, result?.status),
    cost_template_id: text(result?.cost_template_id),
    source_title: text(result?.source_title),
    category_path: text(result?.category_path),
    property_mapping: toPropertyMapping(result?.property_mapping),
    sku_preview_count: toFiniteNumber(result?.sku_preview_count),
    image_transform_enabled: result?.image_transform == null ? null : result.image_transform === 'enabled',
    mall_id: mallId,
  };
  return { headline: publishHeadline(view), ...view };
}

function arrayCount(value) {
  return Array.isArray(value) ? value.length : null;
}

function resolvePositivePriceCents(record, centsKey, yuanKeys) {
  const explicitCents = toFiniteNumber(record?.[centsKey]);
  const cents = explicitCents !== null
    ? explicitCents
    : parseYuanToFen(yuanKeys.map((key) => record?.[key]).find((value) => value != null));
  return cents !== null && cents > 0 ? cents : null;
}

function resolveGroupPriceRangeYuan(skus) {
  if (!Array.isArray(skus) || skus.length === 0) {
    return { min: null, max: null };
  }
  const cents = skus
    .map((sku) => resolvePositivePriceCents(sku, 'sourcePriceCents', ['groupPrice', 'group_price']))
    .filter((value) => value !== null);
  if (cents.length === 0) {
    return { min: null, max: null };
  }
  return {
    min: yuanFromFen(Math.min(...cents)),
    max: yuanFromFen(Math.max(...cents)),
  };
}

function resolveReferencePriceYuan(source) {
  const cents = resolvePositivePriceCents(source, 'sourceReferencePriceCents', ['linePrice', 'line_price']);
  return cents !== null ? yuanFromFen(cents) : null;
}

function sourceFetchHeadline(view) {
  const modeText = view.cache_hit ? '命中本地 v4 临时源缓存' : '已实时抓取源商品';
  const titlePart = view.source_title ? `「${view.source_title}」` : '';
  const line1 = `${modeText}：商品 ${view.source_goods_id ?? '未知'}${titlePart}`;

  const priceRange = view.min_group_price_yuan != null && view.max_group_price_yuan != null
    ? (view.min_group_price_yuan === view.max_group_price_yuan
      ? `${view.min_group_price_yuan.toFixed(2)} 元`
      : `${view.min_group_price_yuan.toFixed(2)}–${view.max_group_price_yuan.toFixed(2)} 元`)
    : '未知';
  const skuCount = view.sku_count ?? '未知';
  const dimCount = view.sku_dimension_count ?? '未知';
  const line2 = `共 ${skuCount} 个 SKU（${dimCount} 维规格），拼单价 ${priceRange}，参考价 ${yuanText(view.reference_price_yuan, '未知')}`;

  const cacheStatus = view.cached ? 'v4 临时缓存已就绪' : 'v4 临时缓存未写入';
  const exportPart = view.exported_file ? `，已导出至 ${view.exported_file}` : '';
  const line3 = `${cacheStatus}${exportPart}`;

  return [line1, line2, line3];
}

/** Project normalized source goods metadata into a sanitized v2 view without raw URLs or SKU/property blobs. */
export function toSourceFetchView(source, {
  goodsId = null,
  cacheHit = false,
  cached = false,
  exportedFile = null,
} = {}) {
  const priceRange = resolveGroupPriceRangeYuan(source?.skus);
  const view = {
    source_goods_id: text(source?.goodsID ?? goodsId),
    source_title: text(source?.goodsName),
    cat_id_1: text(source?.catID1),
    cat_id_2: text(source?.catID2),
    cat_id_3: text(source?.catID3 ?? source?.catID),
    cache_hit: Boolean(cacheHit),
    cached: Boolean(cached),
    sku_dimension_count: arrayCount(source?.skuDimensions),
    sku_count: arrayCount(source?.skus),
    property_count: arrayCount(source?.goodsProperties),
    carousel_count: arrayCount(source?.carousel),
    detail_image_count: arrayCount(source?.detailImgs),
    min_group_price_yuan: priceRange.min,
    max_group_price_yuan: priceRange.max,
    reference_price_yuan: resolveReferencePriceYuan(source),
    exported_file: text(exportedFile),
  };
  return { headline: sourceFetchHeadline(view), ...view };
}
