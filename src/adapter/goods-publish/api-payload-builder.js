import { PddCliError, ExitCodes } from '../../infra/errors.js';
import { parseYuanToFen } from '../../infra/units.js';
import {
  SPEC_DIMENSION_ROLES,
  classifySpecDimensionRole,
  classifySpecDimensions,
  extractDimensionValueText,
  fullCountDiscountPayloadValue,
  isStandardSizeToken,
  normalizeSkuSpecValue,
  parseNonNegativeInt,
  parsePositiveInt,
  resolvePreviewColorDimension,
} from './draft-contract.js';
import { encodePropertyPlanOutbound, encodeRefPid } from './property-handlers.js';
import { buildPreviewUrlMap, encodeSpecModulePropertyEntry } from './draft-integrity.js';
import {
  normalizeTemplatePropertyName,
  normalizeTemplateText,
} from './property-template.js';

const PRIMARY_SIZE_GROUP_NAME_RE = /身高|尺码|尺寸|码数|体重|月龄|年龄|国际标准|欧码|美码|英码|中国码/;
const SIZE_GROUP_NAME_RE = /身高|尺码|尺寸|码数|体重|月龄|年龄|国际标准|欧码|美码|英码|中国码|通用/;

function normalizeSpecValueForQuery(rawText, role) {
  const trimmed = normalizeTemplateText(rawText);
  if (role === SPEC_DIMENSION_ROLES.SIZE) {
    const compact = trimmed.replace(/\s+/g, '');
    if (/^\d+(?:\.\d+)?(?:cm|厘米)$/i.test(compact)) {
      return compact.replace(/(?:cm|厘米)$/i, '');
    }
  }
  return trimmed;
}

function specResolutionError(issue, message, detail = {}) {
  return new PddCliError({
    code: 'E_BUSINESS',
    message,
    hint: '源商品规格无法与商家类目规格安全匹配，已在保存草稿前停止',
    detail: { issue, ...detail },
    exitCode: ExitCodes.BUSINESS,
  });
}

function payloadBuildError(issue, message, detail = {}) {
  return new PddCliError({
    code: 'E_BUSINESS',
    message,
    hint: '草稿 API 编辑请求体缺少必填字段或规格映射不完整，已停止发送',
    detail: { issue, ...detail },
    exitCode: ExitCodes.BUSINESS,
  });
}

function classifySpecModulePropertyRole(property, hasColorDimension) {
  const baseRole = classifySpecDimensionRole(property, { hasColorDimension });
  if (baseRole !== SPEC_DIMENSION_ROLES.CUSTOM) return baseRole;
  if (!hasColorDimension) return SPEC_DIMENSION_ROLES.CUSTOM;
  const values = Array.isArray(property?.values) ? property.values : [];
  if (values.length === 0) return SPEC_DIMENSION_ROLES.CUSTOM;
  const hasSizeGroup = values.some((item) => PRIMARY_SIZE_GROUP_NAME_RE.test(String(item?.group?.name ?? '')));
  if (hasSizeGroup) {
    const allSizeOrGrouped = values.every((item) =>
      SIZE_GROUP_NAME_RE.test(String(item?.group?.name ?? '')) || isStandardSizeToken(item?.value),
    );
    if (allSizeOrGrouped) return SPEC_DIMENSION_ROLES.SIZE;
  }
  return SPEC_DIMENSION_ROLES.CUSTOM;
}

function matchSpecModuleProperty(sourceName, role, specModuleProps) {
  if (specModuleProps.length === 0) return { matched: null, ambiguous: false, reason: null };

  const normalizedSourceName = normalizeTemplatePropertyName(sourceName);
  const exactMatches = specModuleProps.filter((prop) =>
    normalizeTemplatePropertyName(prop?.name) === normalizedSourceName
    && parsePositiveInt(prop?.parentSpecId) != null,
  );
  if (exactMatches.length === 1) {
    return { matched: exactMatches[0], ambiguous: false, reason: null };
  }
  if (exactMatches.length > 1) {
    return { matched: null, ambiguous: true, reason: 'ambiguous_spec_module_name' };
  }

  if (role === SPEC_DIMENSION_ROLES.COLOR || role === SPEC_DIMENSION_ROLES.SIZE) {
    const specHasColor = specModuleProps.some(
      (prop) => classifySpecDimensionRole(prop) === SPEC_DIMENSION_ROLES.COLOR,
    );
    const roleMatches = specModuleProps.filter((prop) =>
      parsePositiveInt(prop?.parentSpecId) != null
      && classifySpecModulePropertyRole(prop, specHasColor) === role,
    );
    if (roleMatches.length === 1) {
      return { matched: roleMatches[0], ambiguous: false, reason: null };
    }
    if (roleMatches.length > 1) {
      return { matched: null, ambiguous: true, reason: 'ambiguous_spec_module_role' };
    }
  }

  return { matched: null, ambiguous: false, reason: null };
}

async function resolveParentSpec(entry, { specModuleProps, getSpecNameList }) {
  const { name: sourceName, role } = entry;
  const moduleMatch = matchSpecModuleProperty(sourceName, role, specModuleProps);
  if (moduleMatch.ambiguous) {
    throw specResolutionError(
      'sku_spec_dimension_unmapped',
      '规格维度在类目模板中存在多个匹配项',
      { dimension_name: sourceName, detected_role: role, reason: moduleMatch.reason },
    );
  }
  if (moduleMatch.matched) {
    return {
      specModuleProperty: moduleMatch.matched,
      parentSpecId: parsePositiveInt(moduleMatch.matched.parentSpecId),
      merchantName: normalizeTemplatePropertyName(moduleMatch.matched.name) || sourceName,
    };
  }

  const specNameList = await getSpecNameList(sourceName, role);
  const normalizedSourceName = normalizeTemplatePropertyName(sourceName);
  const listMatches = specNameList.filter((item) =>
    normalizeTemplatePropertyName(item?.label ?? item?.name ?? item?.value) === normalizedSourceName
    && parsePositiveInt(item?.id) != null,
  );
  if (listMatches.length !== 1) {
    throw specResolutionError(
      'sku_spec_dimension_unmapped',
      '源商品规格维度无法在商家规格名录中唯一匹配',
      {
        dimension_name: sourceName,
        detected_role: role,
        reason: listMatches.length > 1 ? 'ambiguous_spec_name_list' : 'not_found',
        match_count: listMatches.length,
      },
    );
  }
  return {
    specModuleProperty: null,
    parentSpecId: parsePositiveInt(listMatches[0].id),
    merchantName: normalizeTemplatePropertyName(listMatches[0].label ?? listMatches[0].name ?? listMatches[0].value) || sourceName,
  };
}

function recordUniqueSpecId(seenSpecIds, specId, sourceName, valueText) {
  if (seenSpecIds.has(specId)) {
    throw specResolutionError(
      'sku_spec_value_unmapped',
      '多个源商品规格值映射到同一个商家规格 ID',
      { dimension_name: sourceName, value_text: valueText, reason: 'duplicate_spec_id' },
    );
  }
  seenSpecIds.add(specId);
}

function resolveTemplateSpecValue(templateMatches, { sourceName, rawText, seenSpecIds }) {
  if (templateMatches.length > 1) {
    throw specResolutionError(
      'sku_spec_value_unmapped',
      '规格值在类目模板中存在多个匹配项',
      { dimension_name: sourceName, value_text: rawText, reason: 'ambiguous_spec_module_value' },
    );
  }
  const templateHit = templateMatches[0];
  const templateSpecId = templateHit ? parsePositiveInt(templateHit.specId) : null;
  if (!templateHit || templateSpecId == null) return null;

  recordUniqueSpecId(seenSpecIds, templateSpecId, sourceName, rawText);
  return {
    specId: templateSpecId,
    vid: templateHit.vid ?? null,
    value: String(templateHit.value),
    groupId: templateHit.group?.id ?? null,
    groupName: templateHit.group?.name ?? null,
    isCustom: 0,
  };
}

async function resolveQueriedSpecValue(rawText, { numericCatId, parentSpecId, role, sourceName, querySpecByName, seenSpecIds }) {
  const queryName = normalizeSpecValueForQuery(rawText, role);
  if (typeof querySpecByName !== 'function') {
    throw specResolutionError(
      'sku_spec_value_unmapped',
      '规格值未命中类目标准值且缺少规格值查询器',
      { dimension_name: sourceName, value_text: queryName, reason: 'query_spec_unavailable' },
    );
  }
  const queried = await querySpecByName({
    cat_id: numericCatId,
    parent_id: parentSpecId,
    name: queryName,
  });
  const resolvedSpecId = parsePositiveInt(queried?.specId ?? queried);
  if (resolvedSpecId == null) {
    throw specResolutionError(
      'sku_spec_value_unmapped',
      '商家接口未返回有效的规格值 ID',
      { dimension_name: sourceName, value_text: queryName, reason: 'invalid_spec_id' },
    );
  }
  recordUniqueSpecId(seenSpecIds, resolvedSpecId, sourceName, queryName);
  return {
    specId: resolvedSpecId,
    vid: null,
    value: queryName,
    groupId: null,
    groupName: null,
    isCustom: 1,
  };
}

async function resolveDimensionValueMap(dimension, {
  role,
  sourceName,
  numericCatId,
  parentSpecId,
  specModuleProperty,
  querySpecByName,
}) {
  const valueMap = new Map();
  const rawValues = Array.isArray(dimension?.values) ? dimension.values : [];
  const templateValues = Array.isArray(specModuleProperty?.values) ? specModuleProperty.values : [];
  const templateValuesByKey = Map.groupBy(templateValues, (item) => normalizeSkuSpecValue(item?.value));
  const seenSpecIds = new Set();

  for (const rawValue of rawValues) {
    const rawText = extractDimensionValueText(rawValue);
    const lookupKey = rawText ? normalizeSkuSpecValue(rawText) : '';
    if (!lookupKey) continue;
    if (valueMap.has(lookupKey)) {
      throw specResolutionError(
        'sku_spec_value_unmapped',
        '源商品规格值归一化后重复',
        { dimension_name: sourceName, value_text: rawText, reason: 'duplicate_normalized_value' },
      );
    }

    const templateEntry = resolveTemplateSpecValue(templateValuesByKey.get(lookupKey) ?? [], {
      sourceName,
      rawText,
      seenSpecIds,
    });
    const entry = templateEntry ?? await resolveQueriedSpecValue(rawText, {
      numericCatId,
      parentSpecId,
      role,
      sourceName,
      querySpecByName,
      seenSpecIds,
    });
    valueMap.set(lookupKey, entry);
  }

  if (valueMap.size === 0) {
    throw specResolutionError(
      'sku_spec_value_unmapped',
      '源商品规格维度缺少有效规格值',
      { dimension_name: sourceName },
    );
  }
  return valueMap;
}

export async function resolveApiSpecIds({
  catId,
  skuDimensions,
  skus = null,
  specModule = null,
  querySpecByName = null,
  querySpecNameList = null,
} = {}) {
  const numericCatId = parsePositiveInt(catId);
  const rawDimensions = Array.isArray(skuDimensions) ? skuDimensions : [];
  if (rawDimensions.length === 0) return { dimensions: [] };

  const classified = classifySpecDimensions(rawDimensions, { skus });
  if (classified.unsupported.length) {
    const { dimension_name, detected_role, issue } = classified.unsupported[0];
    throw specResolutionError('sku_spec_dimension_unmapped', '源商品规格维度角色不受支持或重复', {
      dimension_name, detected_role, reason: issue,
    });
  }

  const specModuleProps = Array.isArray(specModule?.properties) ? specModule.properties : [];
  let cachedSpecNameList = null;
  const getSpecNameList = async (sourceName, role) => {
    if (typeof querySpecNameList !== 'function') {
      throw specResolutionError(
        'sku_spec_dimension_unmapped',
        '规格维度未在类目模板中命中且缺少规格名录查询器',
        { dimension_name: sourceName, detected_role: role, reason: 'spec_name_list_unavailable' },
      );
    }
    if (cachedSpecNameList === null) {
      const res = await querySpecNameList({ cat_id: numericCatId });
      cachedSpecNameList = Array.isArray(res?.specs) ? res.specs : [];
    }
    return cachedSpecNameList;
  };

  const usedParentSpecIds = new Set();
  const resolvedDimensions = [];
  for (const entry of classified.entries) {
    const { name: sourceName, role, dimension } = entry;
    const { parentSpecId, merchantName, specModuleProperty } = await resolveParentSpec(entry, {
      specModuleProps,
      getSpecNameList,
    });
    if (parentSpecId == null || usedParentSpecIds.has(parentSpecId)) {
      throw specResolutionError(
        'sku_spec_dimension_unmapped',
        '多个源商品规格维度映射到同一个商家规格父 ID',
        { dimension_name: sourceName, detected_role: role, reason: 'duplicate_parent_spec_id' },
      );
    }
    usedParentSpecIds.add(parentSpecId);

    const valueMap = await resolveDimensionValueMap(dimension, {
      role,
      sourceName,
      numericCatId,
      parentSpecId,
      specModuleProperty,
      querySpecByName,
    });
    resolvedDimensions.push({ sourceName, merchantName, role, parentSpecId, specModuleProperty, valueMap });
  }

  return { dimensions: resolvedDimensions };
}

function buildSpecModulePropertyEntry(dim, prop, refPid, lookupKey, entry, previewUrlMap) {
  let imgUrl = '';
  if (dim.role === SPEC_DIMENSION_ROLES.COLOR && previewUrlMap.size > 0) {
    imgUrl = previewUrlMap.get(lookupKey) ?? '';
    if (!imgUrl) {
      throw payloadBuildError(
        'sku_thumb_url_missing',
        '颜色规格缺少已上传的 SKU 预览图',
        { dimension_name: dim.sourceName, color_value: entry.value },
      );
    }
  }
  return encodeSpecModulePropertyEntry({
    templateModuleId: prop.templateModuleId,
    templatePid: prop.templatePid,
    pid: prop.pid,
    refPid,
    vid: entry.vid,
    value: entry.value,
    valueUnit: '',
    parentSpecId: dim.parentSpecId,
    specId: entry.specId,
    note: '',
    imgUrl,
    groupId: entry.groupId,
  });
}

function buildSpecModuleProperties(resolvedDimensions, previewUrlMap) {
  const entries = [];
  for (const dim of resolvedDimensions) {
    const prop = dim.specModuleProperty;
    if (!prop) continue;
    const refPid = encodeRefPid(prop.refPid);
    for (const [lookupKey, entry] of dim.valueMap.entries()) {
      entries.push(buildSpecModulePropertyEntry(dim, prop, refPid, lookupKey, entry, previewUrlMap));
    }
  }
  return entries;
}

function resolvePayloadColorDimensionName(resolvedDimensions, source) {
  const colorDims = resolvedDimensions.filter((dim) => dim.role === SPEC_DIMENSION_ROLES.COLOR);
  if (colorDims.length === 1) return colorDims[0].sourceName;
  if (colorDims.length > 1) return null;
  if (Array.isArray(source?.skuDimensions) && source.skuDimensions.length > 0) {
    const resolved = resolvePreviewColorDimension({
      skuDimensions: source.skuDimensions,
      skus: source.skus,
    });
    if (resolved.ok) return resolved.name;
  }
  return null;
}

function buildCategoryTuple(draft, source, catId) {
  if (Array.isArray(draft?.catIds) && draft.catIds.length > 0) {
    return draft.catIds.map((id) => (id == null ? 0 : Number(id)));
  }
  return [
    Number(source?.catID1 || 0),
    Number(source?.catID2 || 0),
    Number(source?.catID3 || catId),
    0,
  ];
}

function buildCategoryNames(draft) {
  if (Array.isArray(draft?.cats) && draft.cats.length > 0) {
    return draft.cats.map((name) => (name == null || String(name).trim() === '' ? null : String(name)));
  }
  return [];
}

export function toEditPayloadId(id) {
  const text = String(id).trim();
  const numeric = Number(text);
  return Number.isSafeInteger(numeric) ? numeric : text;
}

export function buildEditGalleryItem({
  url,
  type = 1,
  width,
  height,
  includeDimensions = type === 2,
}) {
  const trimmedUrl = typeof url === 'string' ? url.trim() : '';
  if (!includeDimensions) {
    return { url: trimmedUrl, type, file_id: null };
  }
  const numericWidth = Number(width);
  const numericHeight = Number(height);
  return {
    url: trimmedUrl,
    type,
    file_id: null,
    width: Number.isFinite(numericWidth) && numericWidth > 0 ? numericWidth : 0,
    height: Number.isFinite(numericHeight) && numericHeight > 0 ? numericHeight : 0,
  };
}

export function buildEditSkuEntry({
  id = 0,
  limitQuantity = 999999,
  outSkuSn = '',
  isOnsale = 1,
  preSaleTime = 0,
  isSkuGroupPreSale = 0,
  multiPriceInYuan,
  priceInYuan,
  multiPrice,
  price,
  quantityDelta = 0,
  quantity = 0,
  thumbUrl = '',
  weight = 0,
  spec = [],
}) {
  return {
    id,
    limit_quantity: limitQuantity,
    out_sku_sn: outSkuSn,
    is_onsale: isOnsale,
    pre_sale_time: preSaleTime,
    is_sku_group_pre_sale: isSkuGroupPreSale,
    multi_price_in_yuan: multiPriceInYuan,
    price_in_yuan: priceInYuan,
    multi_price: multiPrice,
    price,
    quantity_delta: quantityDelta,
    quantity,
    thumb_url: thumbUrl,
    weight,
    spec,
  };
}

const DEFAULT_EDIT_GROUPS = Object.freeze({
  single_price: 0,
  group_price: 0,
  carnival_price: null,
  customer_num: 2,
  buy_limit: 999999,
  order_limit: 999999,
  regular_limit: null,
  regular_limit_duration: null,
  min_num_of_order: null,
  community_group_buying: 0,
});

export function buildEditPayloadEnvelope({
  goodsId,
  goodsCommitId,
  checkStatus = 0,
  goodsName,
  goodsDesc = goodsName,
  catId,
  catIds,
  cats,
  gallery,
  goodsProperties,
  skus,
  groups = DEFAULT_EDIT_GROUPS,
  marketPriceInYuan,
  marketPrice,
  costTemplateId,
  twoPiecesDiscount = null,
  shipmentLimitSecond = 172800,
  goodsType = 1,
  isRefundable = 1,
  secondHand = 0,
  propertysTid = null,
  sizeSpecId = null,
  sizeParentSpecId = null,
  isSizeChangeCasually = 0,
  isSizeSpecSyncDetail = 0,
  isDraft = false,
  isPreSale = 0,
  isCustoms = 0,
  countryId = '0',
  originCountryId = 0,
  processingCharges = 0,
  processingChargesInYuan = '0',
  processingChargesType = 0,
}) {
  return {
    goods_id: goodsId,
    goods_commit_id: goodsCommitId,
    check_status: checkStatus,
    goods_name: goodsName,
    goods_desc: goodsDesc,
    cat_id: catId,
    cat_ids: catIds,
    cats,
    gallery,
    goods_properties: goodsProperties,
    skus,
    groups: groups === DEFAULT_EDIT_GROUPS ? { ...DEFAULT_EDIT_GROUPS } : groups,
    market_price_in_yuan: marketPriceInYuan,
    market_price: marketPrice,
    cost_template_id: costTemplateId,
    ...(twoPiecesDiscount != null ? { two_pieces_discount: twoPiecesDiscount } : {}),
    shipment_limit_second: shipmentLimitSecond,
    goods_type: goodsType,
    is_refundable: isRefundable,
    second_hand: secondHand,
    propertys_tid: propertysTid,
    size_spec_id: sizeSpecId,
    ...(sizeParentSpecId != null
      ? { size_parent_spec_id: sizeParentSpecId, is_size_change_casually: isSizeChangeCasually }
      : {}),
    is_size_spec_sync_detail: isSizeSpecSyncDetail,
    is_draft: isDraft,
    is_pre_sale: isPreSale,
    is_customs: isCustoms,
    country_id: countryId,
    origin_country_id: originCountryId,
    processing_charges: processingCharges,
    processing_charges_in_yuan: processingChargesInYuan,
    processing_charges_type: processingChargesType,
    is_auto_save: false,
  };
}

function buildOutboundGallery(uploadedCarousel, uploadedDetail) {
  return [
    ...(uploadedCarousel ?? []).map((item) => buildEditGalleryItem({
      url: item?.url,
      type: 1,
      includeDimensions: false,
    })),
    ...(uploadedDetail ?? [])
      .filter((item) => typeof item?.url === 'string' && item.url.trim() !== '')
      .map((item) => buildEditGalleryItem({
        url: item.url,
        type: 2,
        width: item?.width,
        height: item?.height,
        includeDimensions: true,
      })),
  ];
}

function buildSkuSpecEntries(sku, resolvedDimensions, skuIndex) {
  return resolvedDimensions.map((dim) => {
    const lookupKey = normalizeSkuSpecValue(sku?.specValues?.[dim.sourceName]);
    const resolved = lookupKey ? dim.valueMap.get(lookupKey) : null;
    if (!resolved) {
      throw payloadBuildError(
        'sku_spec_value_unmapped',
        'SKU 规格值缺少已解析的商家 spec_id',
        { sku_index: skuIndex, dimension_name: dim.sourceName },
      );
    }
    return {
      parent_id: dim.parentSpecId,
      parent_name: dim.merchantName,
      spec_id: resolved.specId,
      spec_name: resolved.value,
      is_custom: resolved.isCustom,
    };
  });
}

function resolveSkuThumbUrl(sku, colorDimensionName, previewUrlMap, skuIndex) {
  if (previewUrlMap.size === 0) return '';
  const colorKey = colorDimensionName ? normalizeSkuSpecValue(sku?.specValues?.[colorDimensionName]) : '';
  const thumbUrl = colorKey ? (previewUrlMap.get(colorKey) ?? '') : '';
  if (!thumbUrl) {
    throw payloadBuildError(
      'sku_thumb_url_missing',
      'SKU 缺少对应颜色的已上传预览图',
      { sku_index: skuIndex, ...(colorDimensionName ? { dimension_name: colorDimensionName } : {}) },
    );
  }
  return thumbUrl;
}

function buildOutboundSkus({ skuPricing, resolvedDimensions, previewUrlMap, colorDimensionName }) {
  const seenSpecCombinations = new Set();
  return (skuPricing ?? []).map((sku, index) => {
    const spec = buildSkuSpecEntries(sku, resolvedDimensions, index);
    const combinationKey = spec
      .map((entry) => `${entry.parent_id}:${entry.spec_id}`)
      .sort()
      .join('|');
    if (seenSpecCombinations.has(combinationKey)) {
      throw payloadBuildError(
        'sku_combination_duplicate',
        '多个 SKU 映射到同一个商家规格组合',
        { sku_index: index },
      );
    }
    seenSpecCombinations.add(combinationKey);
    return buildEditSkuEntry({
      multiPriceInYuan: String(sku.groupPrice).trim(),
      priceInYuan: String(sku.singlePrice).trim(),
      multiPrice: parseYuanToFen(sku.groupPrice),
      price: parseYuanToFen(sku.singlePrice),
      quantityDelta: parseNonNegativeInt(sku.stock),
      thumbUrl: resolveSkuThumbUrl(sku, colorDimensionName, previewUrlMap, index),
      spec,
    });
  });
}

export function buildApiEditPayload({
  draft,
  source,
  pricingPlan,
  fullCountDiscountRate,
  costTemplateId,
  propertyPlan,
  template,
  specResolution,
  uploadedCarousel,
  uploadedDetail = [],
  uploadedSkuPreviewPlan,
  sizeSpec = null,
} = {}) {
  const goodsId = parsePositiveInt(draft?.goodsId);
  const goodsCommitId = String(draft?.goodsCommitId ?? '').trim();
  const goodsName = String(source?.goodsName ?? '').trim();
  const catId = parsePositiveInt(draft?.catId ?? source?.catID ?? source?.catID3);
  const normalizedCostTemplateId = parsePositiveInt(costTemplateId) ?? String(costTemplateId ?? '').trim();
  const gallery = buildOutboundGallery(uploadedCarousel, uploadedDetail);

  const marketPriceFen = parseYuanToFen(pricingPlan?.marketPrice);
  const marketPriceInYuan = String(pricingPlan?.marketPrice ?? '').trim();
  const twoPiecesDiscount = fullCountDiscountRate != null
    ? fullCountDiscountPayloadValue(fullCountDiscountRate)
    : null;

  const resolvedDimensions = Array.isArray(specResolution?.dimensions) ? specResolution.dimensions : [];
  const previewUrlMap = buildPreviewUrlMap(uploadedSkuPreviewPlan);
  const colorDimensionName = resolvePayloadColorDimensionName(resolvedDimensions, source);
  const skus = buildOutboundSkus({
    skuPricing: pricingPlan?.skuPricing,
    resolvedDimensions,
    previewUrlMap,
    colorDimensionName,
  });

  const plannedList = Array.isArray(propertyPlan) ? propertyPlan : [];
  const goodsProperties = [
    ...encodePropertyPlanOutbound(plannedList),
    ...buildSpecModuleProperties(resolvedDimensions, previewUrlMap),
  ];

  const propertysTid = template?.propertysTid ?? null;
  const goodsDesc = String(source?.goodsDesc ?? goodsName).trim() || goodsName;

  return buildEditPayloadEnvelope({
    goodsId,
    goodsCommitId,
    goodsName,
    goodsDesc,
    catId,
    catIds: buildCategoryTuple(draft, source, catId),
    cats: buildCategoryNames(draft),
    gallery,
    goodsProperties,
    skus,
    marketPriceInYuan,
    marketPrice: marketPriceFen,
    costTemplateId: normalizedCostTemplateId,
    twoPiecesDiscount,
    propertysTid,
    sizeSpecId: sizeSpec?.sizeSpecId ?? null,
    sizeParentSpecId: sizeSpec?.sizeParentSpecId ?? null,
  });
}

export function buildDecorationFloorList(uploadedDetailImages) {
  if (!Array.isArray(uploadedDetailImages) || uploadedDetailImages.length === 0) return [];
  return uploadedDetailImages.map((item) => ({
    type: 'image',
    content_list: [{
      img_url: String(item.url).trim(),
      file_id: null,
      height: parseNonNegativeInt(item?.height) ?? 0,
      width: parseNonNegativeInt(item?.width) ?? 0,
    }],
  }));
}
