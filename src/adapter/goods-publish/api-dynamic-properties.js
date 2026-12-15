import { PddCliError } from '../../infra/errors.js';
import { parsePositiveInt } from './draft-contract.js';
import { encodeIngredientTable, encodeRefPid } from './property-handlers.js';
import {
  mergeDynamicPropertyTemplate,
  normalizeGoodsPropertyTemplate,
} from './property-template.js';

function invalidApiDynamicTemplate(baseTemplate, reason) {
  return {
    ok: false,
    issues: ['dynamic_property_template_invalid'],
    propertysTid: baseTemplate?.propertysTid ?? null,
    properties: [],
    diagnostics: {
      reason,
      drifted_properties: [],
      unresolved_labels: [],
    },
  };
}

export function encodeTemplateQueryPropertyList(currentPlan) {
  const plan = Array.isArray(currentPlan)
    ? currentPlan
    : (Array.isArray(currentPlan?.plan) ? currentPlan.plan : []);
  const propertyList = [];
  for (const property of plan) {
    const refPid = encodeRefPid(property?.refPid);
    if (refPid === undefined) continue;
    for (const item of property?.values ?? []) {
      propertyList.push({
        ref_pid: refPid,
        vid: item?.vid ?? null,
        value: String(item?.value ?? ''),
        p_unit: '',
        table_info_dto: property?.controlType === 18 ? encodeIngredientTable(item?.tableValue) : null,
      });
    }
  }
  return propertyList;
}

function toMergeDefinition(property) {
  return {
    templateModuleId: property.templateModuleId,
    id: property.templatePid,
    pid: property.pid,
    ref_pid: property.refPid,
    name_alias: property.name,
    required: property.required === true,
    is_important: property.important === true,
    control_type: property.controlType,
    value_type: property.valueType,
    choose_max_num: property.chooseMaxNum,
    values: Array.isArray(property.values)
      ? property.values.map((item) => ({ vid: item.vid, value: item.value }))
      : undefined,
  };
}

export async function readApiDynamicPropertyTemplate({
  catId,
  currentTemplate,
  currentPlan,
  fetchTemplateWithProperty,
  mergeTemplate = mergeDynamicPropertyTemplate,
} = {}) {
  const numericCatId = parsePositiveInt(catId);
  const propertyList = encodeTemplateQueryPropertyList(currentPlan);
  let rawResponse;
  try {
    rawResponse = await fetchTemplateWithProperty({
      cat_id: numericCatId,
      goods_type: 1,
      second_hand: 0,
      property_list: propertyList,
    });
  } catch (err) {
    if (err instanceof PddCliError || err?.name === 'AbortError' || err?.code === 'E_ABORTED') throw err;
    return invalidApiDynamicTemplate(currentTemplate, 'request_failed');
  }

  const normalized = rawResponse?.ok === true && Array.isArray(rawResponse?.properties)
    ? rawResponse
    : normalizeGoodsPropertyTemplate(rawResponse);
  if (!normalized?.ok || normalized.properties.length === 0) {
    return invalidApiDynamicTemplate(currentTemplate, 'response_invalid');
  }
  if (currentTemplate?.propertysTid != null
    && normalized.propertysTid != null
    && String(normalized.propertysTid) !== String(currentTemplate.propertysTid)) {
    return invalidApiDynamicTemplate(currentTemplate, 'template_id_mismatch');
  }

  const merged = mergeTemplate(
    currentTemplate,
    normalized.properties.map(toMergeDefinition),
  );
  if (merged?.ok !== true) {
    return merged ?? invalidApiDynamicTemplate(currentTemplate, 'merge_failed');
  }

  const specModule = normalized.specModule ?? currentTemplate.specModule ?? null;
  return specModule ? { ...merged, specModule } : merged;
}
