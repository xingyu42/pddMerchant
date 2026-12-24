import { PddCliError, ExitCodes } from '../../infra/errors.js';
import {
  normalizeCompactPropertyText,
  normalizeTemplatePropertyName,
  normalizeTemplateText,
} from './property-template.js';

const INGREDIENT_PERCENT_PATTERN = /^(.+?)\s*(\d+(?:\.\d)?)\s*%$/;

export const PROPERTY_NAME_ALIASES = new Map([
  ['面料/材质', ['面料俗称', '材质', '材质成分']],
]);

function normalizeSourceValue(value) {
  const normalized = normalizeTemplateText(value);
  // 仅处理源站偶发的 “棉/棉” 重复写法；无斜杠或各段不一致时保留原样。
  if (!normalized.includes('/')) return normalized;
  const parts = normalized.split('/').map(normalizeTemplateText).filter(Boolean);
  if (parts.length > 1 && new Set(parts).size === 1) return parts[0];
  return normalized;
}

function findUniqueTemplateCandidate(templateValues, expectedText) {
  if (!expectedText || !Array.isArray(templateValues)) return null;
  const matches = templateValues.filter(
    (candidate) => normalizeTemplateText(candidate.value) === expectedText,
  );
  return matches.length === 1 ? matches[0] : null;
}

function extractFabricMaterialSegment(sourceProperty, templateProperty, rawValue) {
  const sourceName = normalizeTemplatePropertyName(sourceProperty?.name);
  const targets = PROPERTY_NAME_ALIASES.get(sourceName);
  if (!targets) return null;
  const parts = normalizeTemplateText(rawValue).split('/').map(normalizeTemplateText).filter(Boolean);
  if (parts.length !== 2) return null;
  const targetName = normalizeTemplatePropertyName(templateProperty?.name);
  if (targetName === targets[0]) return parts[0];
  if (targets.slice(1).includes(targetName)) return parts[1];
  return null;
}

function parsePercentTenths(valueText) {
  const trimmed = String(valueText ?? '').trim();
  if (!/^\d+(?:\.\d)?$/.test(trimmed)) return null;
  const [wholePart, fracPart = '0'] = trimmed.split('.');
  const tenths = (Number(wholePart) * 10) + Number(fracPart);
  return Number.isSafeInteger(tenths) && tenths > 0 && tenths <= 1000 ? tenths : null;
}

function scalarValues(value) {
  if (Array.isArray(value)) return value.flatMap(scalarValues);
  if (value && typeof value === 'object') return Object.values(value).flatMap(scalarValues);
  if (value == null) return [];
  return [String(value)];
}

function baseIdsMatch(rawProperty, expectedProperty) {
  return String(rawProperty?.template_pid ?? '') === String(expectedProperty?.templatePid)
    && String(rawProperty?.template_module_id ?? '') === String(expectedProperty?.templateModuleId)
    && String(rawProperty?.pid ?? '') === String(expectedProperty?.pid);
}

export function encodeRefPid(refPid) {
  if (refPid == null) return undefined;
  const text = String(refPid).trim();
  if (!text) return undefined;
  if (/^-?\d+$/.test(text)) {
    const num = Number(text);
    if (Number.isSafeInteger(num)) return num;
  }
  return text;
}

function encodeBaseFields(plannedProperty) {
  const refPid = encodeRefPid(plannedProperty?.refPid);
  return {
    template_module_id: plannedProperty.templateModuleId,
    template_pid: plannedProperty.templatePid,
    pid: plannedProperty.pid,
    ...(refPid !== undefined ? { ref_pid: refPid } : {}),
  };
}

function matchEnumeratedCandidates(sourceProperty, templateProperty) {
  const selected = [];
  for (const rawValue of sourceProperty?.values ?? []) {
    const expected = normalizeSourceValue(rawValue);
    let candidate = findUniqueTemplateCandidate(templateProperty?.values, expected);
    if (!candidate) {
      const segment = extractFabricMaterialSegment(sourceProperty, templateProperty, rawValue);
      if (segment) {
        candidate = findUniqueTemplateCandidate(templateProperty?.values, segment);
      }
    }
    if (!candidate) return null;
    selected.push(candidate);
  }
  const unique = [...new Map(selected.map((item) => [String(item.vid), item])).values()];
  if (unique.length === 0 || unique.length > templateProperty.chooseMaxNum) return null;
  return unique;
}

function matchFreeTextValues(sourceProperty, templateProperty) {
  if (Array.isArray(templateProperty?.values) && templateProperty.values.length > 0) {
    return matchEnumeratedCandidates(sourceProperty, templateProperty);
  }
  const selected = [];
  for (const rawValue of sourceProperty?.values ?? []) {
    const text = normalizeSourceValue(rawValue);
    if (text) selected.push({ vid: null, value: text });
  }
  const uniqueFree = [...new Map(selected.map((item) => [item.value, item])).values()];
  return uniqueFree.length > 0 && uniqueFree.length <= templateProperty.chooseMaxNum
    ? uniqueFree
    : null;
}

function matchIngredientValues(sourceProperty, templateProperty) {
  const selected = [];
  for (const rawValue of sourceProperty?.values ?? []) {
    const normalized = normalizeSourceValue(rawValue);
    let candidate = findUniqueTemplateCandidate(templateProperty?.values, normalized);
    let tableValue = null;

    if (!candidate) {
      const segment = extractFabricMaterialSegment(sourceProperty, templateProperty, rawValue);
      if (segment) {
        candidate = findUniqueTemplateCandidate(templateProperty?.values, segment);
      }
    }

    if (!candidate) {
      const match = normalized.match(INGREDIENT_PERCENT_PATTERN);
      if (match) {
        const label = normalizeTemplateText(match[1]);
        const tenths = parsePercentTenths(match[2]);
        if (tenths != null) {
          candidate = findUniqueTemplateCandidate(templateProperty?.values, label);
          if (candidate) tableValue = match[2];
        }
      }
    }

    if (!candidate) return null;
    selected.push(tableValue == null ? candidate : { ...candidate, tableValue });
  }

  const byVid = new Map();
  for (const item of selected) {
    const key = String(item.vid);
    const existing = byVid.get(key);
    if (existing) {
      if ((existing.tableValue ?? null) !== (item.tableValue ?? null)) return null;
      continue;
    }
    byVid.set(key, item);
  }

  const unique = [...byVid.values()];
  if (unique.length === 0 || unique.length > templateProperty.chooseMaxNum) return null;

  const withPercent = unique.filter((item) => item.tableValue != null);
  if (withPercent.length > 0) {
    if (withPercent.length !== unique.length) return null;
    let totalTenths = 0;
    for (const item of withPercent) {
      const tenths = parsePercentTenths(item.tableValue);
      if (tenths == null) return null;
      totalTenths += tenths;
    }
    if (totalTenths !== 1000) return null;
  }

  return unique;
}

const freeTextHandler = Object.freeze({
  controlType: 0,
  kind: 'free_text',
  supported: true,
  isEnumerated: false,
  matchValues: matchFreeTextValues,
  encodeOutbound(plannedProperty) {
    const base = encodeBaseFields(plannedProperty);
    return (plannedProperty?.values ?? []).map((item) => ({
      ...base,
      ...(item.vid != null ? { vid: item.vid } : {}),
      value: item.value,
      value_unit: '',
      content: '',
    }));
  },
  matchesOutbound(rawProperty, expectedProperty, expectedValue) {
    if (!baseIdsMatch(rawProperty, expectedProperty)) return false;
    const values = scalarValues(rawProperty?.value)
      .map(normalizeCompactPropertyText)
      .filter(Boolean);
    const valueMatches = values.includes(normalizeCompactPropertyText(expectedValue?.value));
    if (expectedValue?.vid != null) {
      return scalarValues(rawProperty?.vid).includes(String(expectedValue.vid)) && valueMatches;
    }
    return valueMatches;
  },
});

const enumeratedHandler = Object.freeze({
  controlType: 1,
  kind: 'enumerated',
  supported: true,
  isEnumerated: true,
  matchValues: matchEnumeratedCandidates,
  encodeOutbound(plannedProperty) {
    const base = encodeBaseFields(plannedProperty);
    return (plannedProperty?.values ?? []).map((item) => ({
      ...base,
      vid: item.vid,
      value: item.value,
      value_unit: '',
      content: '',
    }));
  },
  matchesOutbound(rawProperty, expectedProperty, expectedValue) {
    if (!baseIdsMatch(rawProperty, expectedProperty)) return false;
    return scalarValues(rawProperty?.vid).includes(String(expectedValue?.vid));
  },
});

export function encodeIngredientTable(tableValue) {
  return {
    table_value_list: [{
      value: tableValue != null ? String(tableValue) : null,
      unit: '%',
    }],
  };
}

const ingredientListHandler = Object.freeze({
  controlType: 18,
  kind: 'ingredient_list',
  supported: true,
  isEnumerated: true,
  matchValues: matchIngredientValues,
  encodeOutbound(plannedProperty) {
    const base = encodeBaseFields(plannedProperty);
    return (plannedProperty?.values ?? []).map((item) => ({
      ...base,
      vid: item.vid,
      content: item.value,
      table_info_dto: encodeIngredientTable(item.tableValue),
    }));
  },
  matchesOutbound(rawProperty, expectedProperty, expectedValue) {
    if (!baseIdsMatch(rawProperty, expectedProperty)) return false;
    if (!scalarValues(rawProperty?.vid).includes(String(expectedValue?.vid))) return false;
    const rawTableValue = rawProperty?.table_info_dto?.table_value_list?.[0]?.value;
    if (expectedValue?.tableValue != null) {
      const actualNum = Number(rawTableValue);
      const expectedNum = Number(expectedValue.tableValue);
      return rawTableValue !== '' && rawTableValue != null
        && Number.isFinite(actualNum) && Number.isFinite(expectedNum)
        && Math.abs(actualNum - expectedNum) < 1e-9;
    }
    return rawTableValue == null || String(rawTableValue).trim() === '';
  },
});

const unsupportedHandler = Object.freeze({
  controlType: null,
  kind: 'unsupported',
  supported: false,
  isEnumerated: false,
  matchValues() {
    return null;
  },
  encodeOutbound(plannedProperty) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: '商品属性控件类型暂不支持序列化',
      hint: '商家后台属性模板出现未支持的 control_type，已停止操作',
      detail: {
        issue: 'unsupported_control_type',
        control_type: plannedProperty?.controlType ?? null,
        property_name: plannedProperty?.name ?? null,
        template_pid: plannedProperty?.templatePid ?? null,
      },
      exitCode: ExitCodes.BUSINESS,
    });
  },
  matchesOutbound() {
    return false;
  },
});

const PROPERTY_HANDLER_REGISTRY = new Map([
  [0, freeTextHandler],
  [1, enumeratedHandler],
  [18, ingredientListHandler],
]);

export const SUPPORTED_CONTROL_TYPES = Object.freeze([...PROPERTY_HANDLER_REGISTRY.keys()]);

export function getPropertyHandler(controlType) {
  if (controlType == null || controlType === '') return unsupportedHandler;
  const numeric = typeof controlType === 'number' ? controlType : Number(controlType);
  if (!Number.isSafeInteger(numeric)) return unsupportedHandler;
  return PROPERTY_HANDLER_REGISTRY.get(numeric) ?? unsupportedHandler;
}

export function validateExpectedProperties(goodsProperties, expectedProperties, issues) {
  let expectedCount = 0;
  let matchedCount = 0;
  let enumeratedCount = 0;
  if (!goodsProperties.length && expectedProperties?.length) issues.add('goods_properties_missing');
  for (const property of expectedProperties ?? []) {
    const handler = getPropertyHandler(property.controlType);
    if (!handler.supported) issues.add('unsupported_control_type');
    for (const value of property.values ?? []) {
      expectedCount += 1;
      if (handler.isEnumerated) enumeratedCount += 1;
      if (goodsProperties.some((entry) => handler.matchesOutbound(entry, property, value))) {
        matchedCount += 1;
      } else {
        issues.add('goods_property_mismatch');
      }
    }
  }
  return { expectedCount, matchedCount, enumeratedCount };
}

export function encodePlannedPropertyOutbound(plannedProperty) {
  return getPropertyHandler(plannedProperty?.controlType).encodeOutbound(plannedProperty);
}

export function encodePropertyPlanOutbound(propertyPlan) {
  if (!Array.isArray(propertyPlan)) return [];
  return propertyPlan.flatMap((property) => encodePlannedPropertyOutbound(property));
}
