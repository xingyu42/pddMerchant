import { PddCliError, ExitCodes } from '../../infra/errors.js';
import { parseYuanToFen } from '../../infra/units.js';
import {
  checkDiscountRateValue,
  validateFullCountDiscountRate,
} from '../../adapter/goods-publish/draft-contract.js';
import {
  normalizeTemplatePropertyName,
  normalizeGoodsPropertyTemplate,
  mergeDynamicPropertyTemplate,
} from '../../adapter/goods-publish/property-template.js';
import { getPropertyHandler } from '../../adapter/goods-publish/property-handlers.js';
import {
  buildSkuPreviewPlan,
  normalizeSourceGoodsProperties,
} from './source-normalizer.js';

const MAX_DYNAMIC_PROPERTY_ROUNDS = 5;
const MAX_DIAGNOSTIC_NAMES = 20;
const PROPERTY_NAME_ALIASES = new Map([
  ['面料/材质', ['面料俗称', '材质', '材质成分']],
]);

const PRICING_DEFAULTS = Object.freeze({
  maxSkuRatio: 5,
  maxGroupSourceRatio: 3.0,
});

function parsePositiveIntegerCents(explicitValue, yuanCandidates) {
  if (explicitValue != null) {
    if (typeof explicitValue === 'string' && !/^\d+$/.test(explicitValue.trim())) return null;
    const cents = Number(explicitValue);
    return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
  }
  const yuan = yuanCandidates.find((value) => value != null);
  const cents = parseYuanToFen(yuan);
  return cents != null && cents > 0 ? cents : null;
}

function parseNonNegativeStock(value) {
  if (value == null) return null;
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) return null;
  const stock = Number(value);
  return Number.isSafeInteger(stock) && stock >= 0 ? stock : null;
}

function buildSingleSkuPricing(sku, warnings) {
  const sourcePriceCents = parsePositiveIntegerCents(
    sku?.sourcePriceCents,
    [sku?.groupPrice, sku?.group_price],
  );
  const sourceNormalPriceCents = parsePositiveIntegerCents(
    sku?.sourceNormalPriceCents,
    [sku?.normalPrice, sku?.normal_price],
  );
  const stock = parseNonNegativeStock(sku?.stock ?? sku?.quantity ?? sku?.inventory);
  if (sourcePriceCents == null) warnings.push('source_price_invalid');
  if (sourceNormalPriceCents == null) warnings.push('source_normal_price_invalid');
  if (stock == null) warnings.push('source_stock_missing');
  return {
    sourceSkuId: sku?.sourceSkuId ?? sku?.skuID ?? sku?.skuId ?? '',
    specValues: sku?.specValues,
    sourcePriceCents: sourcePriceCents ?? 0,
    groupPrice: ((sourcePriceCents ?? 0) / 100).toFixed(2),
    singlePrice: ((sourceNormalPriceCents ?? 0) / 100).toFixed(2),
    stock,
  };
}

export function buildPricingPlan(source) {
  const warnings = [];
  const sourceSkus = Array.isArray(source?.skus) ? source.skus : [];
  const referenceCents = parsePositiveIntegerCents(
    source?.sourceReferencePriceCents,
    [source?.linePrice, source?.line_price],
  );
  if (referenceCents == null) warnings.push('source_reference_price_invalid');

  if (sourceSkus.length === 0) {
    warnings.push('source_skus_missing');
    return {
      sourcePrice: 0,
      groupPrice: '0.00',
      singlePrice: '0.00',
      marketPrice: '0.00',
      skuPrices: [],
      skuPricing: [],
      warnings: [...new Set(warnings)],
    };
  }

  const skuPricing = sourceSkus.map((sku) => buildSingleSkuPricing(sku, warnings));
  const first = skuPricing[0];
  return {
    sourcePrice: first.sourcePriceCents / 100,
    groupPrice: first.groupPrice,
    singlePrice: first.singlePrice,
    marketPrice: referenceCents != null ? (referenceCents / 100).toFixed(2) : '0.00',
    skuPrices: skuPricing.map((sku) => sku.groupPrice),
    skuPricing,
    warnings: [...new Set(warnings)],
  };
}

function validateSkuPricingList(skuPricing, errors) {
  if (!Array.isArray(skuPricing)) return;
  if (skuPricing.length === 0) {
    errors.push('source SKU pricing missing');
    return;
  }
  const combinations = new Set();
  for (const sku of skuPricing) {
    const skuLabel = sku?.sourceSkuId || 'unknown';
    const skuGroup = Number.parseFloat(sku?.groupPrice);
    const skuSingle = Number.parseFloat(sku?.singlePrice);
    if (!sku?.sourceSkuId) errors.push('source SKU id missing');
    if (!Number.isFinite(skuGroup) || !Number.isFinite(skuSingle) || skuGroup <= 0 || skuSingle <= 0) {
      errors.push(`SKU price invalid (${skuLabel})`);
    } else if (skuGroup > skuSingle) {
      errors.push(`SKU groupPrice > singlePrice (${skuLabel})`);
    }
    if (!Number.isSafeInteger(sku?.stock) || sku.stock < 0) {
      errors.push(`SKU stock missing (${skuLabel})`);
    }
    const specEntries = Object.entries(sku?.specValues ?? {})
      .map(([name, value]) => [String(name).trim(), String(value).trim()])
      .filter(([name, value]) => name && value)
      .sort(([left], [right]) => left.localeCompare(right));
    if (skuPricing.length > 1 && specEntries.length === 0) {
      errors.push(`SKU specification missing (${skuLabel})`);
    } else if (specEntries.length > 0) {
      const key = specEntries.map(([name, value]) => `${name}=${value}`).join('|');
      if (combinations.has(key)) errors.push(`SKU specification duplicate (${skuLabel})`);
      combinations.add(key);
    }
  }
}

function maxSinglePriceCentsOf(single, skuPricing) {
  const candidates = [Number.isFinite(single) ? Math.round(single * 100) : 0];
  if (Array.isArray(skuPricing)) {
    for (const sku of skuPricing) {
      const fen = parseYuanToFen(sku?.singlePrice);
      if (fen != null) candidates.push(fen);
      else {
        const parsed = Number.parseFloat(sku?.singlePrice);
        if (Number.isFinite(parsed)) candidates.push(Math.round(parsed * 100));
      }
    }
  }
  return Math.max(0, ...candidates);
}

function appendPricingWarnings(plan, group, constraints, warnings) {
  const maxRatio = constraints.maxSkuRatio ?? PRICING_DEFAULTS.maxSkuRatio;
  if (Array.isArray(plan.skuPrices) && plan.skuPrices.length > 1) {
    const prices = plan.skuPrices
      .map((price) => Number.parseFloat(price))
      .filter((price) => Number.isFinite(price) && price > 0);
    if (prices.length > 1) {
      const ratio = Math.max(...prices) / Math.min(...prices);
      if (ratio > maxRatio) warnings.push(`SKU price ratio ${ratio.toFixed(1)} exceeds limit ${maxRatio}`);
    }
  }
  const maxGroupRatio = constraints.maxGroupSourceRatio ?? PRICING_DEFAULTS.maxGroupSourceRatio;
  if (plan.sourcePrice > 0 && group > 0) {
    const ratio = group / plan.sourcePrice;
    if (ratio > maxGroupRatio) {
      warnings.push(`group/source ratio ${ratio.toFixed(2)} exceeds max ${maxGroupRatio}`);
    }
  }
}

export function validatePricingPlan(plan, constraints = {}) {
  if (!plan || typeof plan !== 'object') {
    return { ok: false, errors: ['pricing plan missing'], warnings: [] };
  }
  const errors = [];
  const warnings = [];
  const group = Number.parseFloat(plan.groupPrice);
  const single = Number.parseFloat(plan.singlePrice);
  const market = Number.parseFloat(plan.marketPrice);
  if (!Number.isFinite(group)) errors.push(`groupPrice (${plan.groupPrice}) is not a number`);
  if (!Number.isFinite(single)) errors.push(`singlePrice (${plan.singlePrice}) is not a number`);
  if (!Number.isFinite(market)) errors.push(`marketPrice (${plan.marketPrice}) is not a number`);

  validateSkuPricingList(plan.skuPricing, errors);
  if (Number.isFinite(group) && Number.isFinite(single) && group > single) {
    errors.push(`groupPrice (${plan.groupPrice}) > singlePrice (${plan.singlePrice})`);
  }

  const maxSingleCents = maxSinglePriceCentsOf(single, plan.skuPricing);
  const marketCents = parseYuanToFen(plan.marketPrice) ?? (Number.isFinite(market) ? Math.round(market * 100) : null);
  if (!Number.isFinite(market) || market <= 0 || marketCents == null || marketCents <= 0) {
    errors.push(`marketPrice (${plan.marketPrice}) must be positive`);
  } else if (marketCents <= maxSingleCents) {
    errors.push(`marketPrice (${plan.marketPrice}) must be greater than max singlePrice (${(maxSingleCents / 100).toFixed(2)})`);
  }

  const discountRate = constraints.twoPiecesDiscount ?? constraints.fullCountDiscountRate ?? plan.twoPiecesDiscount;
  if (discountRate !== undefined && !checkDiscountRateValue(discountRate)) {
    errors.push('twoPiecesDiscount must be between 0.50 and 0.99 in 0.01 increments');
  }

  appendPricingWarnings(plan, group, constraints, warnings);
  return { ok: errors.length === 0, errors, warnings };
}

export function buildMediaComparisonKey(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  const candidate = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}${parsed.pathname}`;
    }
    return candidate.split('#', 1)[0].split('?', 1)[0];
  } catch {
    return trimmed.split('#', 1)[0].split('?', 1)[0];
  }
}

function dedupeMediaKeys(urls) {
  if (!Array.isArray(urls)) return [];
  const seen = new Set();
  const keys = [];
  for (const url of urls) {
    const key = buildMediaComparisonKey(url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

function inspectSourceMediaLists(source) {
  const carouselKeys = dedupeMediaKeys(source?.carousel);
  const detailKeys = dedupeMediaKeys(source?.detailImgs);
  if (carouselKeys.length === 0 || detailKeys.length === 0) {
    return { warnings: [] };
  }

  if (
    carouselKeys.length >= 2
    && carouselKeys.length === detailKeys.length
    && carouselKeys.every((key, idx) => key === detailKeys[detailKeys.length - 1 - idx])
  ) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: '源商品轮播图与详情图顺序完全相反，疑似采集结果错位',
      hint: '已在创建商家草稿前停止；请检查源商品采集结果中的 carousel 与 detailImgs',
      detail: {
        issue: 'source_media_lists_reversed',
        carousel_count: carouselKeys.length,
        detail_count: detailKeys.length,
      },
      exitCode: ExitCodes.BUSINESS,
    });
  }

  const detailSet = new Set(detailKeys);
  const overlapCount = carouselKeys.filter((key) => detailSet.has(key)).length;
  const minCount = Math.min(carouselKeys.length, detailKeys.length);
  const warnings = [];
  if (overlapCount > 0 && overlapCount / minCount >= 0.5) {
    warnings.push('source_media_lists_overlapping');
  }
  return { warnings };
}

function sourceEvidenceError(issues, detail = {}) {
  return new PddCliError({
    code: 'E_BUSINESS',
    message: '源商品属性或 SKU 颜色预览图证据不完整',
    hint: '已在创建商家草稿前停止；不会从详情文本、SKU 顺序或相近名称猜测',
    detail: { issues, ...detail },
    exitCode: ExitCodes.BUSINESS,
  });
}

export function planPreDraftPublish(source, { fullCountDiscountRate } = {}) {
  const fullCountDiscount = fullCountDiscountRate !== undefined
    ? validateFullCountDiscountRate(fullCountDiscountRate)
    : null;

  const goodsProperties = normalizeSourceGoodsProperties(
    source?.goodsProperties ?? source?.goodsProperty,
  );
  const preview = buildSkuPreviewPlan({
    skuDimensions: source?.skuDimensions,
    skus: source?.skus,
  });
  const evidenceIssues = [];
  if (goodsProperties.length === 0) evidenceIssues.push('source_properties_missing');
  evidenceIssues.push(...preview.issues);
  if (evidenceIssues.length > 0) {
    throw sourceEvidenceError([...new Set(evidenceIssues)], {
      property_count: goodsProperties.length,
      preview_color_count: preview.plan.length,
    });
  }

  const normalizedSource = { ...source, goodsProperties };
  const pricingPlan = buildPricingPlan(normalizedSource);
  const pricingValidation = validatePricingPlan(pricingPlan, {
    ...(fullCountDiscount ? { twoPiecesDiscount: fullCountDiscount.rate } : {}),
  });
  if (!pricingValidation.ok) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: `定价验证失败: ${pricingValidation.errors.join('; ')}`,
      hint: '已在创建商家草稿前停止；请检查源商品价格、参考价与 SKU 库存规格',
      detail: {
        issues: ['pricing_plan_invalid'],
        errors: pricingValidation.errors,
      },
      exitCode: ExitCodes.BUSINESS,
    });
  }

  const mediaCheck = inspectSourceMediaLists(normalizedSource);

  return {
    source: normalizedSource,
    skuPreviewPlan: preview.plan,
    pricingPlan,
    pricingValidation,
    mediaWarnings: mediaCheck.warnings,
  };
}

function propertyCandidates(sourceProperty, templateProperties) {
  const sourceName = normalizeTemplatePropertyName(sourceProperty.name);
  const aliasTargets = PROPERTY_NAME_ALIASES.get(sourceName);
  const candidates = [];
  if (sourceProperty.refPid) {
    const byRefPid = templateProperties.filter((item) => item.refPid === sourceProperty.refPid);
    if (byRefPid.length > 1) return null;
    if (byRefPid.length === 1) candidates.push(byRefPid[0]);
    if (byRefPid.length === 1 && !aliasTargets) return candidates;
  }
  const targetNames = aliasTargets ?? [sourceName];
  for (const targetName of targetNames) {
    const matches = templateProperties.filter(
      (item) => normalizeTemplatePropertyName(item.name) === targetName,
    );
    if (matches.length > 1) return null;
    if (matches.length === 1) candidates.push(matches[0]);
  }
  return [...new Map(candidates.map((item) => [String(item.templatePid), item])).values()];
}

function criticalPropertyIssue(property) {
  if (property.required) return 'required_property_unmapped';
  return null;
}

function recordUnmappedCritical(property, unmappedRequiredNames) {
  const name = normalizeTemplatePropertyName(property?.name);
  if (!name) return;
  if (property.required) unmappedRequiredNames.add(name);
}

function recordUnmappedImportant(property, unmappedImportantNames) {
  if (!property?.important) return;
  const name = normalizeTemplatePropertyName(property.name);
  if (name) unmappedImportantNames.add(name);
}

function buildPropertyDiagnostics({
  unsupportedControlTypes = new Set(),
  unmappedRequiredNames = new Set(),
  unmappedImportantNames = new Set(),
} = {}) {
  const requiredNames = [...unmappedRequiredNames];
  const importantNames = [...unmappedImportantNames];
  return {
    unsupported_control_types: [...unsupportedControlTypes].sort((left, right) => left - right),
    unmapped_required_names: requiredNames.slice(0, MAX_DIAGNOSTIC_NAMES),
    unmapped_important_names: importantNames.slice(0, MAX_DIAGNOSTIC_NAMES),
    unmapped_required_count: requiredNames.length,
    unmapped_important_count: importantNames.length,
  };
}

function toPlannedProperty(templateProperty, sourceProperty, values) {
  return {
    templateModuleId: templateProperty.templateModuleId,
    templatePid: templateProperty.templatePid,
    pid: templateProperty.pid,
    refPid: templateProperty.refPid,
    name: templateProperty.name,
    sourceName: sourceProperty.name,
    required: templateProperty.required,
    important: templateProperty.important,
    controlType: templateProperty.controlType,
    valueType: templateProperty.valueType,
    chooseMaxNum: templateProperty.chooseMaxNum,
    values,
  };
}

function collectDirectTargetPids(sourceProperties, templateProperties) {
  const directTargetPids = new Set();
  for (const sourceProperty of sourceProperties) {
    if (PROPERTY_NAME_ALIASES.has(normalizeTemplatePropertyName(sourceProperty.name))) continue;
    const directCandidates = propertyCandidates(sourceProperty, templateProperties);
    for (const item of directCandidates ?? []) {
      directTargetPids.add(String(item.templatePid));
    }
  }
  return directTargetPids;
}

function recordCriticalPropertyGap(state, templateProperty, handler) {
  const issue = criticalPropertyIssue(templateProperty);
  if (!issue) return false;
  state.issues.add(issue);
  if (!handler.supported) state.issues.add('unsupported_control_type');
  recordUnmappedCritical(templateProperty, state.unmappedRequiredNames);
  return true;
}

function mapSourcePropertyToPlan(state, sourceProperty, templateProperties, directTargetPids) {
  const isAliasSource = PROPERTY_NAME_ALIASES.has(normalizeTemplatePropertyName(sourceProperty.name));
  const rawCandidates = propertyCandidates(sourceProperty, templateProperties);
  const candidates = isAliasSource && rawCandidates
    ? rawCandidates.filter((item) => !directTargetPids.has(String(item.templatePid)))
    : rawCandidates;
  if (!candidates || candidates.length === 0) {
    state.skippedCount += 1;
    return;
  }
  for (const templateProperty of candidates) {
    state.matchedTemplatePids.add(String(templateProperty.templatePid));
    const handler = getPropertyHandler(templateProperty.controlType);
    if (!handler.supported && Number.isSafeInteger(templateProperty.controlType)) {
      state.unsupportedControlTypes.add(templateProperty.controlType);
    }
    const values = handler.matchValues(sourceProperty, templateProperty);
    if (!values) {
      if (!recordCriticalPropertyGap(state, templateProperty, handler)) {
        recordUnmappedImportant(templateProperty, state.unmappedImportantNames);
        state.skippedCount += 1;
      }
      continue;
    }
    state.plan.push(toPlannedProperty(templateProperty, sourceProperty, values));
  }
}

export function buildInitialPropertyPlan(rawSourceProperties, rawTemplate) {
  const template = rawTemplate?.ok === true && Array.isArray(rawTemplate?.properties)
    ? rawTemplate
    : normalizeGoodsPropertyTemplate(rawTemplate);
  if (!template.ok) {
    return {
      ok: false,
      issues: ['property_template_invalid'],
      warnings: [],
      plan: [],
      skippedCount: 0,
      propertysTid: null,
      diagnostics: buildPropertyDiagnostics(),
    };
  }

  const sourceProperties = normalizeSourceGoodsProperties(rawSourceProperties);
  const state = {
    issues: new Set(),
    matchedTemplatePids: new Set(),
    unsupportedControlTypes: new Set(),
    unmappedRequiredNames: new Set(),
    unmappedImportantNames: new Set(),
    plan: [],
    skippedCount: 0,
  };
  const directTargetPids = collectDirectTargetPids(sourceProperties, template.properties);

  if (sourceProperties.length === 0) state.issues.add('source_properties_missing');
  for (const sourceProperty of sourceProperties) {
    mapSourcePropertyToPlan(state, sourceProperty, template.properties, directTargetPids);
  }
  for (const templateProperty of template.properties) {
    const handler = getPropertyHandler(templateProperty.controlType);
    if (!handler.supported && Number.isSafeInteger(templateProperty.controlType)) {
      state.unsupportedControlTypes.add(templateProperty.controlType);
    }
    if (state.matchedTemplatePids.has(String(templateProperty.templatePid))) continue;
    if (!recordCriticalPropertyGap(state, templateProperty, handler) && templateProperty.important) {
      recordUnmappedImportant(templateProperty, state.unmappedImportantNames);
      state.skippedCount += 1;
    }
  }

  return {
    ok: state.issues.size === 0,
    issues: [...state.issues],
    warnings: state.skippedCount > 0 ? ['property_mapping_partial'] : [],
    plan: state.issues.size === 0 ? state.plan : [],
    skippedCount: state.skippedCount,
    propertysTid: template.propertysTid,
    diagnostics: buildPropertyDiagnostics(state),
  };
}

export function propertyMappingError(mapping) {
  const diag = mapping?.diagnostics ?? {};
  const detail = {
    issues: mapping.issues,
    mapped_property_count: mapping.plan?.length ?? 0,
    skipped_property_count: mapping.skippedCount ?? 0,
  };
  if (Array.isArray(diag.unsupported_control_types) && diag.unsupported_control_types.length > 0) {
    detail.unsupported_control_types = diag.unsupported_control_types;
  }
  if (Array.isArray(diag.unmapped_required_names) && diag.unmapped_required_names.length > 0) {
    detail.unmapped_required_names = diag.unmapped_required_names;
    detail.unmapped_required_count = diag.unmapped_required_count ?? diag.unmapped_required_names.length;
  }
  if (Array.isArray(diag.unmapped_important_names) && diag.unmapped_important_names.length > 0) {
    detail.unmapped_important_names = diag.unmapped_important_names;
    detail.unmapped_important_count = diag.unmapped_important_count ?? diag.unmapped_important_names.length;
  }
  if (diag.reason) {
    detail.drift_reason = diag.reason;
  }
  if (Array.isArray(diag.drifted_properties) && diag.drifted_properties.length > 0) {
    detail.drifted_properties = diag.drifted_properties;
  }
  if (Array.isArray(diag.unresolved_labels) && diag.unresolved_labels.length > 0) {
    detail.unresolved_labels = diag.unresolved_labels;
  }
  return new PddCliError({
    code: 'E_BUSINESS',
    message: '商品属性无法与商家后台模板安全匹配',
    hint: '平台必填属性缺失，或属性模板结构已变化；不会自动选择相近候选',
    detail,
    exitCode: ExitCodes.BUSINESS,
  });
}

export function reconcileDynamicTemplate({
  sourceProperties,
  baseTemplate,
  mappedTemplatePids,
  candidateTemplate,
  candidateDefinitions,
  visibleLabels = null,
}) {
  const mergedTemplate = candidateDefinitions !== undefined
    ? mergeDynamicPropertyTemplate(baseTemplate, candidateDefinitions, visibleLabels)
    : candidateTemplate;

  if (mergedTemplate?.ok !== true) {
    return {
      ok: false,
      converged: false,
      issues: mergedTemplate?.issues ?? ['dynamic_property_template_invalid'],
      diagnostics: mergedTemplate?.diagnostics ?? null,
      template: baseTemplate,
      propertyPlan: null,
      addedPlan: [],
      nextMappedTemplatePids: mappedTemplatePids,
    };
  }

  const nextPlan = buildInitialPropertyPlan(sourceProperties, mergedTemplate);
  if (!nextPlan.ok) {
    return {
      ok: false,
      converged: false,
      issues: nextPlan.issues,
      diagnostics: nextPlan.diagnostics,
      template: mergedTemplate,
      propertyPlan: nextPlan,
      addedPlan: [],
      nextMappedTemplatePids: mappedTemplatePids,
    };
  }

  const known = mappedTemplatePids instanceof Set
    ? mappedTemplatePids
    : new Set((mappedTemplatePids ?? []).map(String));
  const addedPlan = nextPlan.plan.filter((property) => !known.has(String(property.templatePid)));
  const nextMappedTemplatePids = new Set(known);
  for (const property of addedPlan) {
    nextMappedTemplatePids.add(String(property.templatePid));
  }

  return {
    ok: true,
    converged: addedPlan.length === 0,
    issues: [],
    diagnostics: nextPlan.diagnostics,
    template: mergedTemplate,
    propertyPlan: nextPlan,
    addedPlan,
    nextMappedTemplatePids,
  };
}

export async function convergeDynamicProperties({
  sourceProperties,
  initialTemplate,
  initialPlan,
  readDynamicTemplate,
  fillDependentProperties,
  maxRounds = MAX_DYNAMIC_PROPERTY_ROUNDS,
}) {
  let currentTemplate = initialTemplate;
  let currentPlan = initialPlan;
  let mappedTemplatePids = new Set(
    (initialPlan?.plan ?? []).map((property) => String(property.templatePid)),
  );

  for (let round = 0; round < maxRounds; round += 1) {
    const candidateTemplate = await readDynamicTemplate(currentTemplate);
    const step = reconcileDynamicTemplate({
      sourceProperties,
      baseTemplate: currentTemplate,
      mappedTemplatePids,
      candidateTemplate,
    });
    if (!step.ok) {
      throw propertyMappingError({
        issues: step.issues,
        plan: currentPlan.plan,
        skippedCount: currentPlan.skippedCount,
        diagnostics: step.diagnostics,
      });
    }
    currentTemplate = step.template;
    currentPlan = step.propertyPlan;
    mappedTemplatePids = step.nextMappedTemplatePids;
    if (step.converged) {
      return { template: currentTemplate, propertyPlan: currentPlan };
    }
    await fillDependentProperties(step.addedPlan);
  }

  throw propertyMappingError({
    issues: ['dynamic_property_template_unstable'],
    plan: currentPlan.plan,
    skippedCount: currentPlan.skippedCount,
    diagnostics: currentPlan.diagnostics,
  });
}

export {
  normalizeGoodsPropertyTemplate,
  mergeDynamicPropertyTemplate,
  validateFullCountDiscountRate,
};
