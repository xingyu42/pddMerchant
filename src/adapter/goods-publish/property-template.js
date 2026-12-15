import { isSuccessfulResponse } from '../response-interpreter.js';

const ENUMERATED_CONTROL_TYPES = new Set([1, 18]);
const MAX_DIAGNOSTIC_ITEMS = 20;

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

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

function normalizeTemplateValue(rawValue) {
  const value = asObject(rawValue);
  if (!value) return null;
  const vid = value.vid ?? value.id ?? value.value_id;
  const text = normalizeTemplateText(value.value ?? value.text ?? value.name);
  return vid != null && text ? { vid, value: text } : null;
}

function normalizeTemplateProperty(rawProperty, templateModuleId) {
  const property = asObject(rawProperty);
  if (!property) return null;
  const templatePid = property.id ?? property.template_pid;
  const pid = property.pid;
  const name = normalizeTemplatePropertyName(property.name_alias ?? property.name);
  const rawValues = property.values?.content ?? property.values;
  const controlType = Number(property.control_type ?? property.controlType ?? 1);
  const valueType = Number(property.value_type ?? property.valueType ?? 0);
  if (!Number.isSafeInteger(controlType)) return null;
  const allowsOmittedValues = !ENUMERATED_CONTROL_TYPES.has(controlType) && rawValues == null;
  if (templatePid == null || pid == null || !name || (!Array.isArray(rawValues) && !allowsOmittedValues)) return null;
  const values = Array.isArray(rawValues) ? rawValues.map(normalizeTemplateValue).filter(Boolean) : [];
  const chooseMaxNum = Number(property.choose_max_num ?? property.chooseMaxNum ?? 1);
  return {
    templateModuleId,
    templatePid,
    pid,
    refPid: property.ref_pid == null ? '' : normalizeTemplateText(property.ref_pid),
    name,
    required: property.required === true,
    important: property.is_important === true,
    controlType,
    valueType: Number.isSafeInteger(valueType) ? valueType : 0,
    chooseMaxNum: Number.isSafeInteger(chooseMaxNum) && chooseMaxNum > 0 ? chooseMaxNum : 1,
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
  const value = asObject(rawValue);
  if (!value) return null;
  const vid = value.vid ?? value.id ?? value.value_id;
  const text = normalizeTemplateText(value.value ?? value.text ?? value.name);
  if (vid == null || !text) return null;
  return {
    vid,
    value: text,
    specId: parseOptionalPositiveId(value.spec_id ?? value.specId),
    group: normalizeSpecValueGroup(value.group),
  };
}

function normalizeSpecModuleProperty(rawProperty, moduleId) {
  const property = asObject(rawProperty);
  if (!property) return null;
  const templatePid = property.id ?? property.template_pid;
  const pid = property.pid;
  const name = normalizeTemplatePropertyName(property.name_alias ?? property.name);
  if (templatePid == null || pid == null || !name) return null;
  const rawValues = property.values?.content ?? property.values;
  const values = Array.isArray(rawValues) ? rawValues.map(normalizeSpecModuleValue).filter(Boolean) : [];
  const chooseMaxNum = Number(property.choose_max_num ?? property.chooseMaxNum ?? 1);
  return {
    templateModuleId: moduleId,
    templatePid,
    pid,
    refPid: property.ref_pid == null ? '' : normalizeTemplateText(property.ref_pid),
    name,
    parentSpecId: parseOptionalPositiveId(
      property.spec_id ?? property.specId ?? property.parent_spec_id ?? property.parentSpecId,
    ),
    required: property.required === true,
    chooseMaxNum: Number.isSafeInteger(chooseMaxNum) && chooseMaxNum > 0 ? chooseMaxNum : 1,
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
  return {
    source,
    template_module_id: entry.template_module_id ?? moduleId,
    template_pid: entry.template_pid ?? rawProperty?.id ?? rawProperty?.template_pid ?? null,
    pid: entry.pid ?? rawProperty?.pid ?? null,
    ref_pid: entry.ref_pid ?? rawProperty?.ref_pid ?? null,
    name: normalizeTemplatePropertyName(rawProperty?.name_alias ?? rawProperty?.name),
    control_type: Number.isSafeInteger(controlTypeNum) ? controlTypeNum : 1,
    vid: entry.vid ?? null,
    value: normalizedValue,
    v_value: normalizeTemplateText(entry.v_value ?? entry.value ?? ''),
    content: normalizeTemplateText(entry.content ?? entry.v_value ?? entry.value ?? ''),
    spec_id: parseOptionalPositiveId(entry.spec_id ?? entry.specId),
    img_url: typeof entry.img_url === 'string' ? entry.img_url : '',
    table_info_dto: tableInfo,
    table_info_vo: tableInfo,
  };
}

export function extractSavedTemplateProperties(rawTemplate) {
  const payload = unwrapTemplatePayload(rawTemplate);
  const modules = Array.isArray(payload?.modules) ? payload.modules : null;
  if (!payload || !modules) {
    return { ok: false, regular: [], spec: [], all: [] };
  }

  const regular = [];
  for (const rawModule of modules) {
    const module = asObject(rawModule);
    if (!module || !Array.isArray(module.propertys)) continue;
    for (const rawProperty of module.propertys) {
      const savedList = rawProperty?.goods_properties ?? rawProperty?.goodsProperties;
      if (!Array.isArray(savedList)) continue;
      for (const rawEntry of savedList) {
        const normalized = normalizeSavedPropertyEntry(rawEntry, rawProperty, module.id, 'module');
        if (normalized) regular.push(normalized);
      }
    }
  }

  const spec = [];
  const rawSpecModule = asObject(payload.spec_module ?? payload.specModule);
  const rawSpecProps = rawSpecModule?.properties ?? rawSpecModule?.propertys;
  if (rawSpecModule && Array.isArray(rawSpecProps)) {
    for (const rawProperty of rawSpecProps) {
      const savedList = rawProperty?.goods_properties ?? rawProperty?.goodsProperties;
      if (!Array.isArray(savedList)) continue;
      for (const rawEntry of savedList) {
        const normalized = normalizeSavedPropertyEntry(rawEntry, rawProperty, rawSpecModule.id, 'spec_module');
        if (normalized) spec.push(normalized);
      }
    }
  }

  return {
    ok: true,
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
      unresolved_labels: diagnostics.unresolved_labels ?? [],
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

function findUnresolvedVisibleLabels(properties, visibleLabels) {
  if (!Array.isArray(visibleLabels) || visibleLabels.length === 0) return [];
  const knownNames = new Set(properties.map((property) => normalizeTemplatePropertyName(property.name)));
  const unresolved = [];
  const seen = new Set();
  for (const label of visibleLabels) {
    const normalized = normalizeTemplatePropertyName(label);
    if (!normalized || knownNames.has(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    unresolved.push(normalized);
  }
  return unresolved.slice(0, MAX_DIAGNOSTIC_ITEMS);
}

export function mergeDynamicPropertyTemplate(baseTemplate, rawDefinitions, visibleLabels = null) {
  if (baseTemplate?.ok !== true || !Array.isArray(baseTemplate.properties)) {
    return invalidDynamicTemplate(baseTemplate, { reason: 'base_template_invalid' });
  }
  const hasDefinitions = Array.isArray(rawDefinitions) && rawDefinitions.length > 0;
  if (!hasDefinitions) {
    const unresolvedLabels = findUnresolvedVisibleLabels(baseTemplate.properties, visibleLabels);
    return unresolvedLabels.length > 0
      ? invalidDynamicTemplate(baseTemplate, {
          reason: 'unresolved_visible_labels',
          unresolved_labels: unresolvedLabels,
        })
      : baseTemplate;
  }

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
  const unresolvedLabels = findUnresolvedVisibleLabels(properties, visibleLabels);
  if (unresolvedLabels.length > 0) {
    return invalidDynamicTemplate(baseTemplate, {
      reason: 'unresolved_visible_labels',
      unresolved_labels: unresolvedLabels,
    });
  }
  return {
    ok: true,
    issues: [],
    propertysTid: baseTemplate.propertysTid,
    properties,
    specModule: baseTemplate.specModule ?? null,
    diagnostics: {
      added_count: addedCount,
      drifted_properties: [],
      unresolved_labels: [],
    },
  };
}
