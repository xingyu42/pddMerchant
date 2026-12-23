import { PddCliError, ExitCodes, mapErrorToExit } from '../../infra/errors.js';
import { parseYuanToFen } from '../../infra/units.js';
import {
  SPEC_DIMENSION_ROLES,
  classifySpecDimensionRole,
  costTemplateBodyError,
  fullCountDiscountPayloadValue,
  isStandardSizeToken,
  normalizeSkuSpecValue,
  resolvePreviewColorDimension,
} from '../../adapter/goods-publish/draft-contract.js';
import { validateExpectedProperties } from '../../adapter/goods-publish/property-handlers.js';

const DRAFT_DETAIL_SUCCESS_CODES = new Set(['0', '1000000']);
const FATAL_VERIFICATION_ERROR_CODES = new Set([
  'E_AUTH_EXPIRED',
  'E_RATE_LIMIT',
  'E_ABORTED',
  'E_TIMEOUT',
]);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function valueType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function readSpecValues(spec) {
  if (Array.isArray(spec)) {
    return spec.map((item) => item?.spec_name ?? item?.spec_value ?? item);
  }
  if (isObject(spec)) return Object.values(spec);
  return String(spec ?? '').split(/[|,，;/\s]+/);
}

function toPriceCents(price) {
  const fen = parseYuanToFen(price);
  if (fen != null) return fen > 0 ? fen : null;
  const value = Number(price);
  return Number.isFinite(value) && value > 0 ? Math.round(value * 100) : null;
}

function matchExpectedSku(rawSkus, expectedSku, usedIndexes) {
  const expectedValues = Object.values(expectedSku.specValues ?? {})
    .map(normalizeSkuSpecValue)
    .filter(Boolean);
  for (let index = 0; index < rawSkus.length; index += 1) {
    if (usedIndexes.has(index)) continue;
    const tokens = readSpecValues(rawSkus[index]?.spec)
      .map(normalizeSkuSpecValue)
      .filter(Boolean);
    if (expectedValues.every((value) => tokens.includes(value))) return index;
  }
  return -1;
}

function deriveDimensionsFromExpectedSkus(expectedSkus) {
  const byName = new Map();
  for (const sku of expectedSkus ?? []) {
    for (const [rawName, rawValue] of Object.entries(sku?.specValues ?? {})) {
      const name = String(rawName).trim();
      const text = String(rawValue ?? '').trim();
      if (!name || !text) continue;
      if (!byName.has(name)) byName.set(name, new Set());
      byName.get(name).add(text);
    }
  }
  return [...byName.entries()].map(([name, values]) => ({
    name,
    values: [...values].map((text) => ({ id: text, text })),
  }));
}

function resolveExpectedColorDimensionName(expectedSkus, expectedPreview) {
  const skuDimensions = deriveDimensionsFromExpectedSkus(expectedSkus);
  const resolvedByName = resolvePreviewColorDimension({ skuDimensions });
  if (resolvedByName.ok) return resolvedByName.name;
  if (resolvedByName.issue === 'sku_preview_color_dimension_ambiguous') return null;

  if (!expectedPreview || expectedPreview.size === 0) return null;
  const candidates = skuDimensions.filter((dimension) => {
    if (classifySpecDimensionRole(dimension) !== SPEC_DIMENSION_ROLES.CUSTOM) return false;
    const valueTexts = dimension.values.map((item) => item.text);
    if (valueTexts.length === 0 || valueTexts.every(isStandardSizeToken)) return false;
    const normalizedValues = new Set(valueTexts.map(normalizeSkuSpecValue).filter(Boolean));
    if (normalizedValues.size !== expectedPreview.size) return false;
    for (const value of normalizedValues) {
      if (!expectedPreview.has(value)) return false;
    }
    return (expectedSkus ?? []).every((sku) => {
      const normalized = normalizeSkuSpecValue(sku?.specValues?.[dimension.name]);
      return Boolean(normalized) && expectedPreview.has(normalized);
    });
  });
  return candidates.length === 1 ? candidates[0].name : null;
}

function expectedSkuColor(expectedSku, colorDimensionName) {
  if (!colorDimensionName) return '';
  return normalizeSkuSpecValue(expectedSku?.specValues?.[colorDimensionName]);
}

function readOutboundSpecKey(spec) {
  if (!Array.isArray(spec)) return '';
  return spec
    .map((entry) => {
      const parentId = entry?.parent_id ?? null;
      const specId = entry?.spec_id ?? null;
      if (parentId != null || specId != null) {
        return `${parentId ?? ''}:${specId ?? ''}`;
      }
      return normalizeSkuSpecValue(entry?.spec_value ?? entry?.spec_name ?? entry);
    })
    .filter(Boolean)
    .sort()
    .join('|');
}

function validateSkuCombinationUniqueness(skus, issues) {
  const seen = new Set();
  for (const sku of skus) {
    const key = readOutboundSpecKey(sku?.spec);
    if (!key) continue;
    if (seen.has(key)) {
      issues.add('sku_combination_duplicate');
      return;
    }
    seen.add(key);
  }
}

function readSkuStockValue(rawSku) {
  const raw = rawSku?.quantity_delta ?? rawSku?.quantity;
  if (raw == null || raw === '') return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

function compareSkuPricingFields(rawSku, expectedSku, issues) {
  const expectedGroup = toPriceCents(expectedSku.groupPrice);
  const expectedSingle = toPriceCents(expectedSku.singlePrice);
  if (rawSku?.multi_price == null || rawSku.multi_price === '' || Number(rawSku.multi_price) !== expectedGroup) {
    issues.add('sku_group_price_mismatch');
  }
  if (rawSku?.price == null || rawSku.price === '' || Number(rawSku.price) !== expectedSingle) {
    issues.add('sku_single_price_mismatch');
  }
  const stock = readSkuStockValue(rawSku);
  if (stock == null || stock !== expectedSku.stock) issues.add('sku_stock_mismatch');
}

function matchesExpectedSkuPricing(rawSku, expectedSku) {
  const expectedGroup = toPriceCents(expectedSku.groupPrice);
  const expectedSingle = toPriceCents(expectedSku.singlePrice);
  const stock = readSkuStockValue(rawSku);
  return rawSku?.multi_price != null && rawSku.multi_price !== '' && Number(rawSku.multi_price) === expectedGroup
    && rawSku?.price != null && rawSku.price !== '' && Number(rawSku.price) === expectedSingle
    && stock != null && stock === expectedSku.stock;
}

function validateHeaderAndPricingFields(payload, skus, options, issues) {
  const gallery = Array.isArray(payload?.gallery) ? payload.gallery : [];
  if (!String(payload?.goods_name ?? '').trim()) issues.add('title_empty');
  if (gallery.length === 0) issues.add('no_images');

  const templateId = payload?.cost_template_id ?? payload?.costTemplateId;
  if (!templateId) issues.add('no_cost_template');
  else if (options.expectedCostTemplateId != null && String(templateId) !== String(options.expectedCostTemplateId)) {
    issues.add('cost_template_mismatch');
  }

  if (options.expectedFullCountDiscountRate != null) {
    const expectedDiscount = fullCountDiscountPayloadValue(options.expectedFullCountDiscountRate);
    const actualDiscount = payload?.two_pieces_discount;
    if (actualDiscount == null || actualDiscount === '') issues.add('full_count_discount_missing');
    else if (Number(actualDiscount) !== expectedDiscount) issues.add('full_count_discount_mismatch');
  }

  if (skus.length === 0) issues.add('no_skus');
  validateSkuCombinationUniqueness(skus, issues);
  for (const sku of skus) {
    if (!(Number(sku?.multi_price) > 0)) issues.add('sku_group_price_invalid');
    if (!(Number(sku?.price) > 0)) issues.add('sku_single_price_invalid');
    if (readSkuStockValue(sku) == null) issues.add('sku_stock_missing');
  }
  return gallery;
}

function validateExpectedSkus(skus, expectedSkus, expectedSkuPreviewPlan, issues) {
  const expectedPreview = Array.isArray(expectedSkuPreviewPlan)
    ? new Map(expectedSkuPreviewPlan.map((item) => [
        normalizeSkuSpecValue(item.merchantColor),
        String(item.uploadedImageUrl ?? '').trim(),
      ]))
    : null;
  if (!expectedSkus) {
    if (expectedPreview) issues.add('sku_thumb_url_mismatch');
    return;
  }
  if (expectedSkus.length !== skus.length) issues.add('sku_combination_count_mismatch');
  const colorDimensionName = expectedPreview
    ? resolveExpectedColorDimensionName(expectedSkus, expectedPreview)
    : null;
  const usedIndexes = new Set();
  for (const expectedSku of expectedSkus) {
    const index = matchExpectedSku(skus, expectedSku, usedIndexes);
    if (index < 0) {
      issues.add('sku_combination_mismatch');
      continue;
    }
    usedIndexes.add(index);
    const rawSku = skus[index];
    compareSkuPricingFields(rawSku, expectedSku, issues);
    if (expectedPreview) {
      const expectedThumb = expectedPreview.get(expectedSkuColor(expectedSku, colorDimensionName)) ?? '';
      const actualThumb = String(rawSku.thumb_url ?? '').trim();
      if (!actualThumb) issues.add('sku_thumb_url_missing');
      else if (!expectedThumb || actualThumb !== expectedThumb) issues.add('sku_thumb_url_mismatch');
    }
  }
}

export function validateDraftEditPayload(body, options = {}) {
  const issues = new Set();
  const payload = typeof body === 'string' ? JSON.parse(body) : body;
  const goodsProperties = Array.isArray(payload?.goods_properties) ? payload.goods_properties : [];
  const skus = Array.isArray(payload?.skus) ? payload.skus : [];
  const gallery = validateHeaderAndPricingFields(payload, skus, options, issues);

  const expectedProperties = Array.isArray(options.expectedPropertyPlan) ? options.expectedPropertyPlan : null;
  const propSummary = validateExpectedProperties(goodsProperties, expectedProperties, issues);

  const expectedSkus = Array.isArray(options.expectedSkuPricing) ? options.expectedSkuPricing : null;
  validateExpectedSkus(skus, expectedSkus, options.expectedSkuPreviewPlan, issues);

  return {
    ok: issues.size === 0,
    issues: [...issues],
    summary: {
      gallery_count: gallery.length,
      goods_property_count: goodsProperties.length,
      goods_property_expected_value_count: propSummary.expectedCount,
      goods_property_expected_enumerated_value_count: propSummary.enumeratedCount,
      goods_property_matched_value_count: propSummary.matchedCount,
      sku_count: skus.length,
      sku_thumb_count: skus.filter((sku) => String(sku?.thumb_url ?? '').trim()).length,
    },
  };
}

function parseOutgoingBody(postData) {
  if (postData == null || postData === '') {
    throw costTemplateBodyError('保存草稿请求体为空，无法写入运费模板');
  }
  if (typeof postData === 'object' && !Array.isArray(postData)) {
    return structuredClone(postData);
  }
  try {
    const parsed = JSON.parse(postData);
    if (!isObject(parsed)) throw new Error('not object');
    return parsed;
  } catch {
    throw costTemplateBodyError('保存草稿请求体不是 JSON，无法写入运费模板');
  }
}

export function prepareEditPayload(postData, options = {}) {
  const body = parseOutgoingBody(postData);
  const costTemplateId = options.costTemplateId;
  const hasExistingTemplateId = body.cost_template_id != null && String(body.cost_template_id).trim() !== '';
  if (!hasExistingTemplateId && costTemplateId != null && String(costTemplateId).trim() !== '') {
    body.cost_template_id = costTemplateId;
  }
  let validation = null;

  if (options.strictPayload) {
    validation = validateDraftEditPayload(body, {
      expectedCostTemplateId: options.expectedCostTemplateId ?? costTemplateId,
      expectedSkuPricing: options.expectedSkuPricing,
      expectedPropertyPlan: options.expectedPropertyPlan,
      expectedSkuPreviewPlan: options.expectedSkuPreviewPlan,
      expectedFullCountDiscountRate: options.expectedFullCountDiscountRate,
    });
    if (!validation.ok) {
      throw new PddCliError({
        code: 'E_BUSINESS',
        message: `保存草稿请求校验失败: ${validation.issues.join('; ')}`,
        hint: '草稿 API 请求体与源商品数据不一致，已在请求发出前停止',
        detail: { issues: validation.issues, ...validation.summary },
        exitCode: ExitCodes.BUSINESS,
      });
    }
  }

  return { body, validation };
}

function resolveDraftDetailCandidate(payload) {
  if (!isObject(payload)) return { candidate: null, path: null, resultValue: undefined };
  if (Object.hasOwn(payload, 'result')) {
    const resultValue = payload.result;
    if (!isObject(resultValue)) return { candidate: null, path: null, resultValue };
    if (isObject(resultValue.data)) return { candidate: resultValue.data, path: 'result.data', resultValue };
    return { candidate: resultValue, path: 'result', resultValue };
  }
  if (Object.hasOwn(payload, 'data')) {
    const dataValue = payload.data;
    if (!isObject(dataValue)) return { candidate: null, path: null, resultValue: dataValue };
    if (isObject(dataValue.result)) return { candidate: dataValue.result, path: 'data.result', resultValue: dataValue };
    return { candidate: dataValue, path: 'data', resultValue: dataValue };
  }
  const hasDraftField = ['goods_name', 'goodsName', 'cost_template_id', 'costTemplateId', 'gallery', 'galleries']
    .some((key) => Object.hasOwn(payload, key));
  return hasDraftField
    ? { candidate: payload, path: 'root', resultValue: payload }
    : { candidate: null, path: null, resultValue: undefined };
}

export function normalizeDraftDetailResponse(response) {
  const wrapped = isObject(response) && Object.hasOwn(response, 'payload');
  const payload = wrapped ? response.payload : response;
  const httpStatus = wrapped ? response.http_status ?? null : null;
  const httpOk = wrapped ? response.http_ok !== false : true;
  const errorCode = isObject(payload) ? payload.error_code ?? payload.errorCode ?? null : null;
  const successFlag = isObject(payload) && typeof payload.success === 'boolean' ? payload.success : null;
  const businessFailed = successFlag === false
    || (errorCode != null && !DRAFT_DETAIL_SUCCESS_CODES.has(String(errorCode)));
  const { candidate, path, resultValue } = resolveDraftDetailCandidate(payload);

  const observation = {
    http_status: httpStatus,
    business_success: successFlag,
    error_code: errorCode,
    result_type: valueType(resultValue),
    candidate_path: path,
    field_keys: candidate ? Object.keys(candidate).sort().slice(0, 50) : [],
    reason: null,
  };

  if (!httpOk || businessFailed || !candidate) {
    observation.reason = !httpOk
      ? 'http_failure'
      : (businessFailed ? 'business_failure' : 'result_unavailable');
    return { available: false, data: null, observation };
  }

  const data = {
    goods_name: candidate.goods_name ?? candidate.goodsName ?? '',
    cost_template_id: candidate.cost_template_id ?? candidate.costTemplateId ?? null,
    gallery: candidate.gallery ?? candidate.galleries ?? [],
  };
  if (Object.hasOwn(candidate, 'two_pieces_discount')) data.two_pieces_discount = candidate.two_pieces_discount;
  else if (Object.hasOwn(candidate, 'twoPiecesDiscount')) data.two_pieces_discount = candidate.twoPiecesDiscount;
  if (Object.hasOwn(candidate, 'sku') || Object.hasOwn(candidate, 'skus')) {
    data.sku = Array.isArray(candidate.sku)
      ? candidate.sku
      : (Array.isArray(candidate.skus) ? candidate.skus : []);
  }
  if (Object.hasOwn(candidate, 'size_spec_id')) data.size_spec_id = candidate.size_spec_id;
  return { available: true, data, observation };
}

function validateReadbackSkus(actualSkus, expectedSkus, issues) {
  if (!Array.isArray(actualSkus) || !Array.isArray(expectedSkus)) return;
  if (actualSkus.length !== expectedSkus.length) {
    issues.add('sku_combination_count_mismatch');
  }
  const hasSpecs = actualSkus.some((sku) => {
    const tokens = readSpecValues(sku?.spec).map(normalizeSkuSpecValue).filter(Boolean);
    return tokens.length > 0;
  });
  const singleWithoutSpecs = expectedSkus.every((sku) => Object.keys(sku?.specValues ?? {}).length === 0);
  if (hasSpecs || singleWithoutSpecs) {
    const usedIndexes = new Set();
    for (const expectedSku of expectedSkus) {
      const index = matchExpectedSku(actualSkus, expectedSku, usedIndexes);
      if (index < 0) {
        issues.add('sku_combination_mismatch');
        continue;
      }
      usedIndexes.add(index);
      compareSkuPricingFields(actualSkus[index], expectedSku, issues);
    }
    return;
  }

  const usedIndexes = new Set();
  const unmatchedExpected = [];
  for (const expectedSku of expectedSkus) {
    const index = actualSkus.findIndex(
      (rawSku, i) => !usedIndexes.has(i) && matchesExpectedSkuPricing(rawSku, expectedSku),
    );
    if (index >= 0) {
      usedIndexes.add(index);
    } else {
      unmatchedExpected.push(expectedSku);
    }
  }
  const remainingActual = actualSkus.filter((_sku, i) => !usedIndexes.has(i));
  const pairCount = Math.min(unmatchedExpected.length, remainingActual.length);
  for (let i = 0; i < pairCount; i += 1) {
    compareSkuPricingFields(remainingActual[i], unmatchedExpected[i], issues);
  }
}

function collectDraftIssues(detail, {
  expectedCostTemplateId,
  expectedFullCountDiscountRate,
  expectedSkuPricing,
} = {}) {
  const issues = [];
  if (!detail.goods_name) issues.push('title_empty');
  const actualTemplateId = detail.cost_template_id ?? detail.costTemplateId;
  if (!actualTemplateId) issues.push('no_cost_template');
  else if (expectedCostTemplateId != null && String(actualTemplateId) !== String(expectedCostTemplateId)) {
    issues.push('cost_template_mismatch');
  }
  if (expectedFullCountDiscountRate != null) {
    const expectedDiscount = fullCountDiscountPayloadValue(expectedFullCountDiscountRate);
    const hasActualDiscount = Object.hasOwn(detail, 'two_pieces_discount')
      || Object.hasOwn(detail, 'twoPiecesDiscount');
    const actualDiscount = detail.two_pieces_discount ?? detail.twoPiecesDiscount;
    if (hasActualDiscount && Number(actualDiscount) !== expectedDiscount) {
      issues.push('full_count_discount_mismatch');
    }
  }
  if (!Array.isArray(detail.gallery) || detail.gallery.length === 0) issues.push('no_images');
  if (Object.hasOwn(detail, 'sku') && Array.isArray(expectedSkuPricing)) {
    const skuIssues = new Set();
    validateReadbackSkus(detail.sku, expectedSkuPricing, skuIssues);
    issues.push(...skuIssues);
  }
  return issues;
}

function assertDraftVerification(verification, goodsCommitId) {
  if (verification.ok) return;
  throw new PddCliError({
    code: 'E_BUSINESS',
    message: `草稿校验失败: ${verification.issues.join('; ')}`,
    hint: '保存草稿后关键字段缺失，已阻止继续提交发布',
    detail: { goods_commit_id: goodsCommitId ?? null, issues: verification.issues },
    exitCode: ExitCodes.BUSINESS,
  });
}

export function verifyDraftDetail(response, options = {}) {
  if (options.signal?.aborted || response?.name === 'AbortError' || FATAL_VERIFICATION_ERROR_CODES.has(response?.code)) {
    if (response instanceof Error) throw response;
    const code = response?.code ?? 'E_ABORTED';
    throw new PddCliError({
      code,
      message: response?.message ?? '草稿回查被中止或受阻',
      exitCode: mapErrorToExit({ code }),
    });
  }
  if (response instanceof Error || response?.transportError === true) {
    return {
      ok: true,
      issues: [],
      skipped: true,
      warnings: ['draft_verification_unavailable'],
      observation: {
        http_status: null,
        business_success: null,
        error_code: response?.code ?? null,
        result_type: 'undefined',
        candidate_path: null,
        field_keys: [],
        reason: 'transport_error',
      },
    };
  }

  const normalized = normalizeDraftDetailResponse(response);
  if (!normalized.available) {
    return {
      ok: true,
      issues: [],
      skipped: true,
      warnings: ['draft_verification_unavailable'],
      observation: normalized.observation,
    };
  }

  const issues = collectDraftIssues(normalized.data, {
    expectedCostTemplateId: options.expectedCostTemplateId,
    expectedFullCountDiscountRate: options.expectedFullCountDiscountRate,
    expectedSkuPricing: options.expectedSkuPricing,
  });
  const result = {
    ok: issues.length === 0,
    issues,
    skipped: false,
    warnings: [],
    observation: normalized.observation,
  };
  if (options.strictVerify) assertDraftVerification(result, options.goodsCommitId);
  return result;
}
