import { PddCliError, ExitCodes } from '../../infra/errors.js';

export function parseNonNegativeInt(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    value = Number(trimmed);
  }
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function parsePositiveInt(value) {
  const number = parseNonNegativeInt(value);
  return number > 0 ? number : null;
}

export function checkDiscountRateValue(discountRate) {
  if (typeof discountRate !== 'number' && typeof discountRate !== 'string') return null;
  if (typeof discountRate === 'string' && discountRate.trim() === '') return null;
  const rate = Number(discountRate);
  const payloadValue = Math.round(rate * 100);
  if (!Number.isFinite(rate)
    || rate < 0.5
    || rate > 0.99
    || Math.abs((rate * 100) - payloadValue) >= 1e-9) {
    return null;
  }
  return {
    rate: payloadValue / 100,
    displayValue: (payloadValue / 10).toFixed(1),
    payloadValue,
  };
}

export function validateFullCountDiscountRate(discountRate) {
  const parsed = checkDiscountRateValue(discountRate);
  if (parsed) return parsed;
  throw new PddCliError({
    code: 'E_CONFIG_INVALID',
    message: '满件折扣运行配置无效',
    hint: '将 fullCountDiscountRate 配置为 0.50-0.99，步长 0.01',
    detail: { field: 'fullCountDiscountRate', value_type: typeof discountRate },
    exitCode: ExitCodes.GENERAL,
  });
}

export function fullCountDiscountPayloadValue(discountRate) {
  return validateFullCountDiscountRate(discountRate).payloadValue;
}

export function normalizeSkuSpecValue(value) {
  const normalized = String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '');
  return /^\d+(?:\.\d+)?(?:cm|厘米)$/.test(normalized)
    ? normalized.replace(/(?:cm|厘米)$/, '')
    : normalized;
}

export const SPEC_DIMENSION_ROLES = Object.freeze({
  COLOR: 'color',
  SIZE: 'size',
  CUSTOM: 'custom',
});

const COLOR_DIMENSION_NAME_RE = /颜色|花色|色系/;
const SIZE_DIMENSION_NAME_RE = /尺码|尺寸|身高|码数|规格/;

const LETTER_SIZE_RE = /^(?:(?:[2-6])?X[SL]|X{1,5}[SL]|[SML])(?:码)?$/i;
const CHINESE_SIZE_RE = /^(?:均码|通码|大码|中码|小码|加大码|特大码|加小码)$/;
const HEIGHT_CM_SIZE_RE = /^([1-9]\d{1,2})(?:cm|厘米)$/i;
const NUMERIC_MA_SIZE_RE = /^([1-9]\d{1,2})码$/;
const BARE_HEIGHT_SIZE_RE = /^([1-9]\d{1,2})$/;
const STATURE_CHEST_SIZE_RE = /^(1[4-9]\d)\/(\d{2,3}[A-C]?)$/i;

export function extractDimensionValueText(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return String(value.text ?? value.name ?? value.value ?? '').trim();
  }
  return String(value ?? '').trim();
}

function extractDimensionValueTexts(dimension) {
  if (!Array.isArray(dimension?.values)) return [];
  return [...new Set(dimension.values.map(extractDimensionValueText).filter(Boolean))];
}

export function isStandardSizeToken(value) {
  const normalized = String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, '');
  if (!normalized) return false;
  if (CHINESE_SIZE_RE.test(normalized)) return true;
  if (LETTER_SIZE_RE.test(normalized)) return true;
  if (STATURE_CHEST_SIZE_RE.test(normalized)) return true;

  const cmMatch = HEIGHT_CM_SIZE_RE.exec(normalized);
  if (cmMatch) {
    const num = Number(cmMatch[1]);
    return num >= 50 && num <= 200;
  }

  const maMatch = NUMERIC_MA_SIZE_RE.exec(normalized);
  if (maMatch) {
    const num = Number(maMatch[1]);
    return num >= 24 && num <= 200;
  }

  const bareMatch = BARE_HEIGHT_SIZE_RE.exec(normalized);
  if (bareMatch) {
    const num = Number(bareMatch[1]);
    return num >= 52 && num <= 195;
  }

  return false;
}

export function classifySpecDimensionRole(dimension, {
  hasColorDimension = false,
  inferredColorDimensionName = null,
} = {}) {
  const name = String(dimension?.name ?? '').trim();
  if (COLOR_DIMENSION_NAME_RE.test(name)) return SPEC_DIMENSION_ROLES.COLOR;
  if (SIZE_DIMENSION_NAME_RE.test(name)) return SPEC_DIMENSION_ROLES.SIZE;
  if (inferredColorDimensionName && name === String(inferredColorDimensionName).trim()) {
    return SPEC_DIMENSION_ROLES.COLOR;
  }
  if (hasColorDimension) {
    const values = extractDimensionValueTexts(dimension);
    if (values.length > 0 && values.every(isStandardSizeToken)) {
      return SPEC_DIMENSION_ROLES.SIZE;
    }
  }
  return SPEC_DIMENSION_ROLES.CUSTOM;
}

function isThumbUrlColorCandidate(dimension, skus) {
  const name = String(dimension?.name ?? '').trim();
  if (!name || SIZE_DIMENSION_NAME_RE.test(name)) return false;
  const values = extractDimensionValueTexts(dimension);
  if (values.length < 2) return false;
  if (values.every(isStandardSizeToken)) return false;

  const groupedUrls = new Map(values.map((value) => [value, new Set()]));
  for (const sku of skus) {
    const value = String(sku?.specValues?.[name] ?? '').trim();
    const thumbUrl = typeof sku?.thumbUrl === 'string' ? sku.thumbUrl.trim() : '';
    if (!groupedUrls.has(value) || !thumbUrl) return false;
    groupedUrls.get(value).add(thumbUrl);
  }

  const distinctUrls = new Set();
  for (const value of values) {
    const urls = groupedUrls.get(value);
    if (!urls || urls.size !== 1) return false;
    const [onlyUrl] = urls;
    if (distinctUrls.has(onlyUrl)) return false;
    distinctUrls.add(onlyUrl);
  }
  return distinctUrls.size === values.length;
}

export function resolvePreviewColorDimension({ skuDimensions, skus } = {}) {
  const dimensions = Array.isArray(skuDimensions) ? skuDimensions : [];
  const explicitColorDims = dimensions.filter(
    (dimension) => COLOR_DIMENSION_NAME_RE.test(String(dimension?.name ?? '').trim()),
  );
  if (explicitColorDims.length === 1) {
    return {
      ok: true,
      issue: null,
      dimension: explicitColorDims[0],
      name: String(explicitColorDims[0].name).trim(),
      source: 'name',
    };
  }
  if (explicitColorDims.length > 1) {
    return {
      ok: false,
      issue: 'sku_preview_color_dimension_ambiguous',
      dimension: null,
      name: null,
      source: null,
    };
  }

  const skuList = Array.isArray(skus) ? skus : [];
  if (skuList.length > 0) {
    const inferred = dimensions.filter((dimension) => isThumbUrlColorCandidate(dimension, skuList));
    if (inferred.length === 1) {
      return {
        ok: true,
        issue: null,
        dimension: inferred[0],
        name: String(inferred[0].name).trim(),
        source: 'thumb_url',
      };
    }
    if (inferred.length > 1) {
      return {
        ok: false,
        issue: 'sku_preview_color_dimension_ambiguous',
        dimension: null,
        name: null,
        source: null,
      };
    }
  }

  return {
    ok: false,
    issue: 'sku_preview_color_dimension_missing',
    dimension: null,
    name: null,
    source: null,
  };
}

export function classifySpecDimensions(skuDimensions, { skus = null } = {}) {
  const dimensions = Array.isArray(skuDimensions) ? skuDimensions : [];
  const resolvedColor = resolvePreviewColorDimension({ skuDimensions: dimensions, skus });
  const inferredColorDimensionName = resolvedColor.ok && resolvedColor.source === 'thumb_url'
    ? resolvedColor.name
    : null;
  const hasExplicitColor = dimensions.some(
    (dimension) => COLOR_DIMENSION_NAME_RE.test(String(dimension?.name ?? '').trim()),
  );
  const hasColorDimension = hasExplicitColor || Boolean(inferredColorDimensionName);

  const classified = { color: null, size: null, entries: [], unsupported: [] };
  for (const dimension of dimensions) {
    const name = String(dimension?.name ?? '').trim();
    const role = classifySpecDimensionRole(dimension, {
      hasColorDimension,
      inferredColorDimensionName,
    });
    classified.entries.push({ name, role, dimension });
    if (role === SPEC_DIMENSION_ROLES.COLOR && !classified.color) {
      classified.color = dimension;
    } else if (role === SPEC_DIMENSION_ROLES.SIZE && !classified.size) {
      classified.size = dimension;
    } else {
      classified.unsupported.push({
        issue: 'sku_dimension_role_unsupported',
        dimension_name: name || 'unknown',
        detected_role: role,
      });
    }
  }
  return classified;
}

export function costTemplateBodyError(message) {
  return new PddCliError({
    code: 'E_BUSINESS',
    message,
    hint: '确认草稿保存请求仍为 JSON 格式，并包含可注入的编辑 payload',
    exitCode: ExitCodes.BUSINESS,
  });
}
