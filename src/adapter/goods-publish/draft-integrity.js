import { normalizeSkuSpecValue, SPEC_DIMENSION_ROLES } from './draft-contract.js';
import { encodeRefPid } from './property-handlers.js';

const FATAL_READ_ERROR_CODES = new Set(['E_AUTH_EXPIRED', 'E_RATE_LIMIT', 'E_ABORTED', 'E_TIMEOUT']);

export function isFatalReadError(err, signal) {
  return Boolean(signal?.aborted) || err?.name === 'AbortError' || FATAL_READ_ERROR_CODES.has(err?.code);
}

export function validPositiveId(value) {
  return (typeof value === 'string' && /^[1-9]\d*$/.test(value))
    || (Number.isSafeInteger(value) && value > 0);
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

export function sameEntries(expected, actual, key) {
  if (expected.length !== actual.length) return false;
  const left = expected.map(key).sort();
  const right = actual.map(key).sort();
  return left.every((value, index) => value === right[index]);
}

export function galleryType(item) {
  const type = item?.type ?? 1;
  const numeric = typeof type === 'string' && /^[1-9]\d*$/.test(type) ? Number(type) : type;
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

export function galleryIssues(gallery, expected) {
  if (!Array.isArray(gallery) || !gallery.length) return ['no_images'];
  const actualBuckets = { 1: [], 2: [] };
  for (const item of gallery) {
    const type = galleryType(item);
    const key = buildMediaComparisonKey(item?.url);
    if (!key || (type !== 1 && type !== 2)) return ['gallery_invalid'];
    actualBuckets[type].push(key);
  }
  const expectedBuckets = expected ? { 1: [], 2: [] } : null;
  if (expectedBuckets) {
    for (const item of expected) {
      const type = galleryType(item);
      if (type === 1 || type === 2) expectedBuckets[type].push(buildMediaComparisonKey(item?.url));
    }
  }
  const issues = [];
  for (const type of [1, 2]) {
    const actual = actualBuckets[type];
    const planned = expectedBuckets?.[type];
    const label = type === 1 ? 'carousel_gallery' : 'detail_gallery';
    if ((type === 1 && !actual.length) || (planned && actual.length < planned.length)) {
      issues.push(`${label}_dropped`);
    } else if (planned && !sameEntries(planned, actual, (value) => value)) {
      issues.push(`${label}_mismatch`);
    }
  }
  return issues;
}

export function buildPreviewUrlMap(uploadedSkuPreviewPlan) {
  const map = new Map();
  if (!Array.isArray(uploadedSkuPreviewPlan)) return map;
  for (const item of uploadedSkuPreviewPlan) {
    const key = normalizeSkuSpecValue(item?.merchantColor);
    const url = typeof item?.uploadedImageUrl === 'string' ? item.uploadedImageUrl.trim() : '';
    if (key && url) map.set(key, url);
  }
  return map;
}

export function encodeSpecModulePropertyEntry({
  templateModuleId,
  templatePid,
  pid,
  refPid,
  vid = null,
  value = '',
  valueUnit = '',
  parentSpecId,
  specId,
  note = '',
  imgUrl = '',
  groupId,
}) {
  return {
    template_module_id: templateModuleId,
    template_pid: templatePid,
    pid,
    ...(refPid != null ? { ref_pid: refPid } : {}),
    vid: vid ?? null,
    value: value ?? '',
    value_unit: valueUnit ?? '',
    ...(parentSpecId != null ? { parent_spec_id: parentSpecId } : {}),
    ...(specId != null ? { spec_id: specId } : {}),
    note: note ?? '',
    img_url: typeof imgUrl === 'string' ? imgUrl : '',
    ...(groupId != null ? { group_id: groupId } : {}),
  };
}

export function expectedSpecProperties(dimensions, previews) {
  const images = buildPreviewUrlMap(previews);
  const expected = [];
  for (const dim of dimensions) {
    const prop = dim.specModuleProperty;
    if (!prop) continue;
    const refPid = encodeRefPid(prop.refPid);
    for (const [key, value] of dim.valueMap) {
      expected.push(encodeSpecModulePropertyEntry({
        templateModuleId: prop.templateModuleId,
        templatePid: prop.templatePid,
        pid: prop.pid,
        refPid,
        vid: value.vid,
        value: value.value,
        valueUnit: '',
        parentSpecId: dim.parentSpecId,
        specId: value.specId,
        note: '',
        imgUrl: dim.role === SPEC_DIMENSION_ROLES.COLOR ? images.get(key) ?? '' : '',
        groupId: value.groupId,
      }));
    }
  }
  return expected;
}

function specIdentity(prop) {
  return JSON.stringify([
    ...['template_module_id', 'template_pid', 'pid', 'ref_pid', 'parent_spec_id', 'spec_id', 'vid', 'group_id']
      .map(field => String(prop[field] ?? '')),
    prop.value, prop.value_unit, prop.note, buildMediaComparisonKey(prop.img_url),
  ]);
}

export function validSpecProperty(prop) {
  return prop && Object.hasOwn(prop, 'vid') && typeof prop.img_url === 'string'
    && typeof prop.value === 'string' && prop.value.trim() !== ''
    && typeof prop.value_unit === 'string' && typeof prop.note === 'string'
    && ['template_module_id', 'template_pid', 'pid', 'parent_spec_id', 'spec_id']
      .every(field => validPositiveId(prop[field]));
}

export function matchesSpecs(expected, actual) {
  return Array.isArray(actual) && actual.every(validSpecProperty) && sameEntries(expected, actual, specIdentity);
}

export function targetMatches(detail, goodsId, commitId) {
  return (goodsId == null || detail.goods_id == null || String(detail.goods_id) === String(goodsId))
    && (commitId == null || [detail.goods_commit_id, detail.id].every(id => id == null || String(id) === String(commitId)));
}
