import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '../../infra/units.js';
import { isSuccessfulResponse } from '../response-interpreter.js';

const ENUMERATED_CONTROL_TYPES = new Set([1, 18]);
const MAX_DIAGNOSTIC_ITEMS = 20;

const asObject = (value) => (isRecord(value) ? value : null);

export function normalizeTemplateText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[‐‑‒–—―]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeTemplatePropertyName(value) {
  return normalizeTemplateText(value).replace(/^重要\s*/, '');
}

export function normalizeCompactPropertyText(value) {
  return normalizeTemplateText(value)
    .replace(/\s+/g, '')
    .replace(/^重要/, '');
}

function parseBaseValue(rawValue) {
  const value = asObject(rawValue);
  if (!value) return null;
  const vid = value.vid ?? value.id ?? value.value_id;
  const text = normalizeTemplateText(value.value ?? value.text ?? value.name);
  return vid != null && text ? { raw: value, vid, value: text } : null;
}

function parseBaseProperty(rawProperty, templateModuleId) {
  const property = asObject(rawProperty);
  if (!property) return null;
  const templatePid = property.id ?? property.template_pid;
  const pid = property.pid;
  const name = normalizeTemplatePropertyName(property.name_alias ?? property.name);
  if (templatePid == null || pid == null || !name) return null;
  const chooseMaxNum = Number(property.choose_max_num ?? property.chooseMaxNum ?? 1);
  return {
    raw: property,
    rawValues: property.values?.content ?? property.values,
    base: {
      templateModuleId,
      templatePid,
      pid,
      refPid: property.ref_pid == null ? '' : normalizeTemplateText(property.ref_pid),
      name,
      required: property.required === true,
      chooseMaxNum: Number.isSafeInteger(chooseMaxNum) && chooseMaxNum > 0 ? chooseMaxNum : 1,
    },
  };
}

function normalizeTemplateValue(rawValue) {
  const parsed = parseBaseValue(rawValue);
  return parsed ? { vid: parsed.vid, value: parsed.value } : null;
}

function normalizeTemplateProperty(rawProperty, templateModuleId) {
  const parsed = parseBaseProperty(rawProperty, templateModuleId);
  if (!parsed) return null;
  const { raw, rawValues, base } = parsed;
  const controlType = Number(raw.control_type ?? raw.controlType ?? 1);
  const valueType = Number(raw.value_type ?? raw.valueType ?? 0);
  if (!Number.isSafeInteger(controlType)) return null;
  const allowsOmittedValues = !ENUMERATED_CONTROL_TYPES.has(controlType) && rawValues == null;
  if (!Array.isArray(rawValues) && !allowsOmittedValues) return null;
  const values = Array.isArray(rawValues) ? rawValues.map(normalizeTemplateValue).filter(Boolean) : [];
  return {
    ...base,
    important: raw.is_important === true,
    controlType,
    valueType: Number.isSafeInteger(valueType) ? valueType : 0,
    values,
  };
}

function parseOptionalPositiveId(value) {
  if (value == null || value === '') return null;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function normalizeSpecValueGroup(rawGroup) {
  const group = asObject(rawGroup);
  if (!group) return null;
  const id = parseOptionalPositiveId(group.id);
  const name = normalizeTemplateText(group.name);
  if (id == null && !name) return null;
  return { id, name };
}

function normalizeSpecModuleValue(rawValue) {
  const parsed = parseBaseValue(rawValue);
  if (!parsed) return null;
  return {
    vid: parsed.vid,
    value: parsed.value,
    specId: parseOptionalPositiveId(parsed.raw.spec_id ?? parsed.raw.specId),
    group: normalizeSpecValueGroup(parsed.raw.group),
  };
}

function normalizeSpecModuleProperty(rawProperty, moduleId) {
  const parsed = parseBaseProperty(rawProperty, moduleId);
  if (!parsed) return null;
  const { raw, rawValues, base } = parsed;
  const values = Array.isArray(rawValues) ? rawValues.map(normalizeSpecModuleValue).filter(Boolean) : [];
  return {
    ...base,
    parentSpecId: parseOptionalPositiveId(
      raw.spec_id ?? raw.specId ?? raw.parent_spec_id ?? raw.parentSpecId,
    ),
    values,
  };
}

function normalizeSpecModule(rawSpecModule) {
  const specModule = asObject(rawSpecModule);
  if (!specModule || specModule.id == null) return null;
  const rawProps = specModule.properties ?? specModule.propertys;
  if (!Array.isArray(rawProps)) return null;
  const properties = rawProps
    .map((rawProp) => normalizeSpecModuleProperty(rawProp, specModule.id))
    .filter(Boolean);
  if (properties.length === 0) return null;
  return {
    moduleId: specModule.id,
    properties,
  };
}

function normalizeTemplate(template) {
  const modules = Array.isArray(template?.modules) ? template.modules : [];
  if (modules.length === 0) return null;
  const properties = [];
  for (const rawModule of modules) {
    const module = asObject(rawModule);
    if (!module || module.id == null || !Array.isArray(module.propertys)) return null;
    for (const rawProperty of module.propertys) {
      const property = normalizeTemplateProperty(rawProperty, module.id);
      if (!property) return null;
      properties.push(property);
    }
  }
  if (properties.length === 0) return null;
  return {
    propertysTid: template.id ?? modules[0].id,
    properties,
    specModule: normalizeSpecModule(template.spec_module ?? template.specModule),
  };
}

function unwrapTemplatePayload(rawTemplate) {
  const envelope = asObject(rawTemplate);
  if (!envelope) return null;
  const result = asObject(envelope.result);
  if (!result) return envelope;
  const succeeded = isSuccessfulResponse(envelope, { mode: 'flag-or-code' });
  return succeeded ? result : null;
}

export function normalizeGoodsPropertyTemplate(rawTemplate) {
  const normalized = normalizeTemplate(unwrapTemplatePayload(rawTemplate));
  return normalized
    ? { ok: true, issues: [], ...normalized }
    : { ok: false, issues: ['property_template_invalid'], propertysTid: null, properties: [], specModule: null };
}

function normalizeSavedPropertyEntry(rawEntry, rawProperty, moduleId, source) {
  const entry = asObject(rawEntry);
  if (!entry) return null;
  const controlTypeNum = Number(rawProperty?.control_type ?? rawProperty?.controlType ?? 1);
  const tableInfo = asObject(entry.table_info_vo) ?? asObject(entry.table_info_dto) ?? null;
  const normalizedValue = normalizeTemplateText(entry.value ?? entry.v_value ?? entry.content ?? '');
  const groupVo = asObject(entry.group_vo ?? entry.groupVo);
  const groupId = parseOptionalPositiveId(entry.group_id ?? entry.groupId ?? groupVo?.id);
  const parentSpecId = parseOptionalPositiveId(
    entry.parent_spec_id ?? entry.parentSpecId ?? (source === 'spec_module' ? rawProperty?.spec_id : null),
  );
  const valueUnit = normalizeTemplateText(entry.value_unit ?? entry.p_unit ?? '');
  const note = normalizeTemplateText(entry.note ?? '');
  const rawVid = entry.vid ?? null;
  const vid = source === 'spec_module' && (rawVid === 0 || rawVid === '0') ? null : rawVid;
  return {
    source,
    template_module_id: entry.template_module_id ?? moduleId,
    template_pid: entry.template_pid ?? rawProperty?.id ?? rawProperty?.template_pid ?? null,
    pid: entry.pid ?? rawProperty?.pid ?? null,
    ref_pid: entry.ref_pid ?? rawProperty?.ref_pid ?? null,
    name: normalizeTemplatePropertyName(rawProperty?.name_alias ?? rawProperty?.name),
    control_type: Number.isSafeInteger(controlTypeNum) ? controlTypeNum : 1,
    vid,
    value: normalizedValue,
    v_value: normalizeTemplateText(entry.v_value ?? entry.value ?? ''),
    content: normalizeTemplateText(entry.content ?? entry.v_value ?? entry.value ?? ''),
    spec_id: parseOptionalPositiveId(entry.spec_id ?? entry.specId),
    ...(parentSpecId != null ? { parent_spec_id: parentSpecId } : {}),
    ...(groupId != null ? { group_id: groupId } : {}),
    ...(source === 'spec_module' || entry.value_unit != null || entry.p_unit != null ? { value_unit: valueUnit } : {}),
    ...(source === 'spec_module' || entry.note != null ? { note } : {}),
    img_url: typeof entry.img_url === 'string' ? entry.img_url : '',
    table_info_dto: tableInfo,
    table_info_vo: tableInfo,
  };
}

const SAVED_SPEC_FIELDS = new Set([
  'p_unit', 'vid', 'v_value', 'ref_pid', 'parent_spec_id', 'spec_id', 'note', 'img_url', 'group_vo',
]);

function isValidSavedGroupVo(rawGroupVo) {
  if (rawGroupVo == null) return true;
  const groupVo = asObject(rawGroupVo);
  if (!groupVo) return false;
  return Object.keys(groupVo).length === 0 || parseOptionalPositiveId(groupVo.id) != null;
}

function customSelectionsCovered(owner, saved = []) {
  const custom = owner?.custom_goods_properties;
  if (custom == null) return true;
  if (!Array.isArray(custom)) return false;
  if (custom.length === 0) return true;
  if (!Array.isArray(saved) || saved.length === 0) return false;
  const seen = new Set();
  return custom.every(entry => {
    if (!asObject(entry) || !entry.parent_spec_id || !entry.spec_id) return false;
    if (Object.keys(entry).some(key => !SAVED_SPEC_FIELDS.has(key))
      || typeof entry.v_value !== 'string' || !entry.v_value.trim()
      || !isValidSavedGroupVo(entry.group_vo)
      || ['img_url', 'p_unit', 'note'].some(key => entry[key] != null && typeof entry[key] !== 'string')) return false;
    const key = `${entry.parent_spec_id}:${entry.spec_id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    let matches = 0;
    for (const row of saved) {
      if (isDeepStrictEqual(row, entry)) {
        matches += 1;
        if (matches > 1) return false;
      }
    }
    return matches === 1;
  });
}

function collectSavedModuleProperties(rawProps, moduleId, source, out, state) {
  for (const rawProperty of rawProps) {
    const savedList = rawProperty?.goods_properties ?? rawProperty?.goodsProperties;
    if (!state.unsafeCustom && !customSelectionsCovered(rawProperty, source === 'spec_module' ? savedList : [])) {
      state.unsafeCustom = true;
    }
    if (!asObject(rawProperty) || (savedList != null && !Array.isArray(savedList))) state.invalidStructure = true;
    if (!Array.isArray(savedList)) continue;
    if (source === 'spec_module' && savedList.length && moduleId == null) state.invalidStructure = true;
    for (const rawEntry of savedList) {
      const normalized = normalizeSavedPropertyEntry(rawEntry, rawProperty, moduleId, source);
      if (normalized) out.push(normalized);
      else state.invalidStructure = true;
    }
  }
}

export function extractSavedTemplateProperties(rawTemplate) {
  const payload = unwrapTemplatePayload(rawTemplate);
  const modules = Array.isArray(payload?.modules) ? payload.modules : null;
  if (!payload || !modules) {
    return { ok: false, regular: [], spec: [], all: [] };
  }

  const state = {
    unsafeCustom: !customSelectionsCovered(payload),
    invalidStructure: false,
  };
  const regular = [];
  for (const rawModule of modules) {
    const module = asObject(rawModule);
    if (!state.unsafeCustom && !customSelectionsCovered(module)) state.unsafeCustom = true;
    if (!module || !Array.isArray(module.propertys)) {
      state.invalidStructure = true;
      continue;
    }
    collectSavedModuleProperties(module.propertys, module.id, 'module', regular, state);
  }

  const spec = [];
  const rawSpecModule = asObject(payload.spec_module ?? payload.specModule);
  const rawSpecProps = rawSpecModule?.properties ?? rawSpecModule?.propertys;
  if (!state.unsafeCustom && !customSelectionsCovered(rawSpecModule)) state.unsafeCustom = true;
  if ((payload.spec_module ?? payload.specModule) != null && !Array.isArray(rawSpecProps)) state.invalidStructure = true;
  if (rawSpecModule && Array.isArray(rawSpecProps)) {
    collectSavedModuleProperties(rawSpecProps, rawSpecModule.id, 'spec_module', spec, state);
  }

  return {
    ok: !state.unsafeCustom && !state.invalidStructure,
    ...(state.unsafeCustom ? { issue: 'draft_custom_properties_unsupported' } : {}),
    regular,
    spec,
    all: [...regular, ...spec],
  };
}

function invalidDynamicTemplate(baseTemplate, diagnostics = {}) {
  return {
    ok: false,
    issues: ['dynamic_property_template_invalid'],
    propertysTid: baseTemplate?.propertysTid ?? null,
    properties: [],
    diagnostics: {
      reason: diagnostics.reason ?? 'dynamic_template_invalid',
      drifted_properties: diagnostics.drifted_properties ?? [],
    },
  };
}

function serializeTemplateValues(values) {
  return JSON.stringify((Array.isArray(values) ? values : []).map((value) => [String(value.vid), value.value]));
}

function diffPropertySchema(existing, incoming) {
  const changedFields = [];
  if (String(existing.templateModuleId) !== String(incoming.templateModuleId)) changedFields.push('templateModuleId');
  if (String(existing.pid) !== String(incoming.pid)) changedFields.push('pid');
  if (String(existing.refPid) !== String(incoming.refPid)) changedFields.push('refPid');
  if (existing.name !== incoming.name) changedFields.push('name');
  if (existing.required !== incoming.required) changedFields.push('required');
  if (existing.important !== incoming.important) changedFields.push('important');
  if (existing.controlType !== incoming.controlType) changedFields.push('controlType');
  if (existing.valueType !== incoming.valueType) changedFields.push('valueType');
  if (existing.chooseMaxNum !== incoming.chooseMaxNum) changedFields.push('chooseMaxNum');
  if (serializeTemplateValues(existing.values) !== serializeTemplateValues(incoming.values)) {
    changedFields.push('values');
  }
  return changedFields;
}

function groupDynamicDefinitions(baseTemplate, rawDefinitions) {
  const baseModules = new Map(baseTemplate.properties.map((property) => [
    String(property.templateModuleId),
    property.templateModuleId,
  ]));
  const fallbackModuleId = baseModules.size === 1 ? [...baseModules.values()][0] : null;
  const grouped = new Map();
  for (const definition of rawDefinitions) {
    const moduleId = definition?.templateModuleId ?? definition?.template_module_id ?? fallbackModuleId;
    if (moduleId == null) return null;
    const key = String(moduleId);
    if (!grouped.has(key)) grouped.set(key, { moduleId, propertys: [] });
    grouped.get(key).propertys.push(definition);
  }
  return grouped;
}

export function mergeDynamicPropertyTemplate(baseTemplate, rawDefinitions) {
  if (baseTemplate?.ok !== true || !Array.isArray(baseTemplate.properties)) {
    return invalidDynamicTemplate(baseTemplate, { reason: 'base_template_invalid' });
  }
  const hasDefinitions = Array.isArray(rawDefinitions) && rawDefinitions.length > 0;
  if (!hasDefinitions) return baseTemplate;

  const grouped = groupDynamicDefinitions(baseTemplate, rawDefinitions);
  if (!grouped) {
    return invalidDynamicTemplate(baseTemplate, { reason: 'module_id_ambiguous' });
  }

  const normalized = normalizeGoodsPropertyTemplate({
    id: baseTemplate.propertysTid,
    modules: [...grouped.values()].map(({ moduleId, propertys }) => ({ id: moduleId, propertys })),
  });
  if (!normalized.ok) {
    return invalidDynamicTemplate(baseTemplate, { reason: 'definition_invalid' });
  }

  const merged = new Map(baseTemplate.properties.map((property) => [String(property.templatePid), property]));
  const driftedProperties = [];
  let addedCount = 0;
  for (const property of normalized.properties) {
    const key = String(property.templatePid);
    const existing = merged.get(key);
    if (existing) {
      const changedFields = diffPropertySchema(existing, property);
      if (changedFields.length > 0 && driftedProperties.length < MAX_DIAGNOSTIC_ITEMS) {
        driftedProperties.push({
          template_pid: key,
          name: existing.name,
          changed_fields: changedFields,
        });
      }
      continue;
    }
    merged.set(key, property);
    addedCount += 1;
  }

  if (driftedProperties.length > 0) {
    return invalidDynamicTemplate(baseTemplate, {
      reason: 'property_schema_drift',
      drifted_properties: driftedProperties,
    });
  }

  const properties = [...merged.values()];
  return {
    ok: true,
    issues: [],
    propertysTid: baseTemplate.propertysTid,
    properties,
    specModule: baseTemplate.specModule ?? null,
    diagnostics: {
      added_count: addedCount,
      drifted_properties: [],
    },
  };
}
