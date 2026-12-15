import { PddCliError, ExitCodes, responseShapeError } from '../../infra/errors.js';
import { PDD_HOME } from '../auth-state.js';
import {
  extractSavedTemplateProperties,
  normalizeGoodsPropertyTemplate,
} from '../goods-publish/property-template.js';
import { isSuccessfulResponse, mapWriteBusinessError, WRITE_SUCCESS_RULE } from '../response-interpreter.js';

function requireParamValue(value, field, endpoint) {
  const text = value == null ? '' : String(value).trim();
  if (!text) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: `${endpoint}: missing required parameter ${field}`,
      hint: `请提供有效的 ${field}`,
      detail: { endpoint, field },
      exitCode: ExitCodes.USAGE,
    });
  }
  return text;
}

function toOptionalPositiveNumber(value) {
  if (value == null || value === '') return null;
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function toFiniteNumberOrNull(value) {
  if (value == null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function redactSignatureRaw(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  const clone = { ...raw };
  if (Object.hasOwn(clone, 'signature')) clone.signature = '[REDACTED]';
  if (Object.hasOwn(clone, 'upload_sign')) clone.upload_sign = '[REDACTED]';
  if (clone.result && typeof clone.result === 'object' && !Array.isArray(clone.result)) {
    const resultClone = { ...clone.result };
    if (Object.hasOwn(resultClone, 'signature')) resultClone.signature = '[REDACTED]';
    if (Object.hasOwn(resultClone, 'upload_sign')) resultClone.upload_sign = '[REDACTED]';
    clone.result = resultClone;
  }
  return clone;
}

export function mapPublishBusinessError(raw) {
  return mapWriteBusinessError(raw, { notFound: false, businessLabel: '发布业务错误' });
}

function mapPublishSubmitError(raw) {
  const mapped = mapPublishBusinessError(raw);
  if (!mapped) return null;
  return {
    ...mapped,
    hint: '保存草稿已完成，但提交发布被平台拒绝',
  };
}

function templateSuccessRule(raw) {
  return isSuccessfulResponse(raw, WRITE_SUCCESS_RULE) || normalizeGoodsPropertyTemplate(raw).ok;
}

export const GOODS_PUBLISH_CATEGORY_DETAIL = {
  name: 'goods.publish.category_detail',
  readOnly: true,
  strategy: 'page-api',
  method: 'GET',
  nav: { url: PDD_HOME },
  apiUrl: (params = {}) => {
    const catId = requireParamValue(params.cat_id ?? params.catId, 'cat_id', 'goods.publish.category_detail');
    const query = new URLSearchParams({ catId });
    return `/vodka/v2/mms/category/detail?${query.toString()}`;
  },
  buildPayload: () => null,
  normalize: (raw) => {
    const result = raw?.result && typeof raw.result === 'object' ? raw.result : (raw ?? {});
    const catId = toOptionalPositiveNumber(result.id ?? result.cat_id ?? result.cat_id_3);
    const catIds = [
      Number(result.cat_id_1 || 0),
      Number(result.cat_id_2 || 0),
      Number(result.cat_id_3 || 0),
      Number(result.cat_id_4 || 0),
    ];
    const cats = [
      result.cat_id_1_name,
      result.cat_id_2_name,
      result.cat_id_3_name,
      result.cat_id_4_name,
    ].map((name) => (typeof name === 'string' && name.trim() ? name.trim() : null));
    return {
      catId,
      catIds,
      cats,
      categoryPath: cats.filter(Boolean).join(' > '),
      invalidQualification: Boolean(result.cat_qualification_detail?.inValid),
      priceRangeRatio: toFiniteNumberOrNull(result.price_range_ratio),
      raw,
    };
  },
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_CATEGORY_IS_OPEN = {
  name: 'goods.publish.category_is_open',
  readOnly: true,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/vodka/v2/mms/categories/isOpenToMall',
  buildPayload: (params = {}) => {
    const catId = Number(requireParamValue(params.cat_id ?? params.catId, 'cat_id', 'goods.publish.category_is_open'));
    return { catIdList: [catId] };
  },
  normalize: (raw, params = {}) => {
    const key = String(params.cat_id ?? params.catId ?? '').trim();
    const map = raw?.result && typeof raw.result === 'object' ? raw.result : (raw ?? {});
    return {
      open: Boolean(key && map?.[key] === true),
      raw,
    };
  },
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_CREATE_DRAFT = {
  name: 'goods.publish.create_draft',
  readOnly: false,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/v2/mms/edit/commit/create_new',
  buildPayload: (params = {}) => ({
    cat_id: params.cat_id,
    cat_ids: params.cat_ids,
    cats: params.cats,
  }),
  normalize: (raw) => {
    const goodsCommitId = String(raw?.goods_commit_id ?? raw?.result?.goods_commit_id ?? '').trim();
    const rawGoodsId = raw?.goods_id ?? raw?.result?.goods_id;
    const goodsId = String(rawGoodsId ?? '').trim();
    if ([goodsCommitId, goodsId].some((id) => !id || id === 'null' || id === 'undefined')) {
      throw responseShapeError('goods.publish.create_draft', 'result.goods_commit_id/goods_id');
    }
    return {
      goods_commit_id: goodsCommitId,
      goods_id: typeof rawGoodsId === 'number' ? rawGoodsId : goodsId,
      raw,
    };
  },
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_TEMPLATE = {
  name: 'goods.publish.template',
  readOnly: false,
  strategy: 'page-api',
  method: 'GET',
  nav: { url: PDD_HOME },
  apiUrl: (params = {}) => {
    const catId = requireParamValue(params.cat_id ?? params.catId, 'cat_id', 'goods.publish.template');
    const query = new URLSearchParams({ catId });
    const commitId = params.goods_commit_id ?? params.goodsCommitId;
    const goodsId = params.goods_id ?? params.goodsId;
    if (commitId != null && String(commitId).trim() !== '') {
      query.set('goodsCommitId', String(commitId).trim());
    }
    if (goodsId != null && String(goodsId).trim() !== '') {
      query.set('goodsId', String(goodsId).trim());
    }
    return `/draco-ms/mms/template/mall?${query.toString()}`;
  },
  buildPayload: () => null,
  normalize: (raw) => ({
    ...normalizeGoodsPropertyTemplate(raw),
    savedProperties: extractSavedTemplateProperties(raw),
  }),
  successRule: templateSuccessRule,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY = {
  name: 'goods.publish.template_with_property',
  readOnly: false,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/draco-ms/mms/template/with/property',
  buildPayload: (params = {}) => ({
    cat_id: Number(params.cat_id ?? params.catId),
    goods_type: params.goods_type ?? 1,
    second_hand: params.second_hand ?? 0,
    property_list: Array.isArray(params.property_list) ? params.property_list : [],
  }),
  normalize: normalizeGoodsPropertyTemplate,
  successRule: templateSuccessRule,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_QUERY_SPEC_BY_NAME = {
  name: 'goods.publish.query_spec_by_name',
  readOnly: false,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/v2/mms/query/spec/by/name',
  buildPayload: (params = {}) => ({
    cat_id: Number(params.cat_id ?? params.catId),
    parent_id: Number(params.parent_id ?? params.parentId),
    name: String(params.name ?? ''),
  }),
  normalize: (raw) => ({
    specId: toOptionalPositiveNumber(raw?.result ?? raw?.spec_id ?? raw?.specId),
    raw,
  }),
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_QUERY_SPEC_NAME_LIST = {
  name: 'goods.publish.query_spec_name_list',
  readOnly: true,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/v2/mms/query/spec/name/list',
  buildPayload: (params = {}) => ({
    cat_id: Number(params.cat_id ?? params.catId),
  }),
  normalize: (raw) => {
    const rawList = Array.isArray(raw?.result)
      ? raw.result
      : (Array.isArray(raw?.specs) ? raw.specs : []);
    const specs = rawList
      .map((item) => ({
        id: toOptionalPositiveNumber(item?.id ?? item?.value),
        label: String(item?.label ?? item?.name ?? '').trim(),
        key: String(item?.key ?? ''),
        recommended: Boolean(item?.is_recommended),
      }))
      .filter((item) => item.id != null && item.label.length > 0);
    return { specs, raw };
  },
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_EDIT_DRAFT = {
  name: 'goods.publish.edit_draft',
  readOnly: false,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/mms/goodsCommit/action/edit',
  buildPayload: (params = {}) => params.payload ?? {},
  normalize: (raw) => ({
    success: isSuccessfulResponse(raw, WRITE_SUCCESS_RULE),
    raw,
  }),
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_COMMIT_DETAIL = {
  name: 'goods.publish.commit_detail',
  readOnly: false,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/v2/mms/query/commit/detail',
  buildPayload: (params = {}) => {
    const payload = {
      goods_commit_id: params.goods_commit_id ?? params.goodsCommitId,
    };
    const goodsId = params.goods_id ?? params.goodsId;
    if (goodsId != null && String(goodsId).trim() !== '') {
      payload.goods_id = goodsId;
    }
    return payload;
  },
  normalize: (raw) => ({
    detail: raw?.result && typeof raw.result === 'object' ? raw.result : null,
    raw,
  }),
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_SAVE_DECORATION = {
  name: 'goods.publish.save_decoration',
  readOnly: false,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/forward/gorse/mms/goods/decoration/commit/save',
  buildPayload: (params = {}) => ({
    goods_id: params.goods_id ?? params.goodsId,
    goods_commit_id: params.goods_commit_id ?? params.goodsCommitId,
    decoration_floor_list: params.decoration_floor_list ?? params.floor_list ?? [],
  }),
  normalize: (raw) => ({
    success: isSuccessfulResponse(raw, WRITE_SUCCESS_RULE),
    raw,
  }),
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_QUERY_DECORATION = {
  name: 'goods.publish.query_decoration',
  readOnly: false,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/forward/gorse/mms/goods/decoration/commit/query/V2',
  buildPayload: (params = {}) => ({
    goods_commit_id: params.goods_commit_id ?? params.goodsCommitId,
    goods_id: params.goods_id ?? params.goodsId,
  }),
  normalize: (raw) => ({
    floorList: Array.isArray(raw?.result?.floor_list) ? raw.result.floor_list : [],
    decoration: raw?.result && typeof raw.result === 'object' ? raw.result : null,
    raw,
  }),
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_SUBMIT = {
  name: 'goods.publish.submit',
  readOnly: false,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/v2/mms/edit/commit/submit',
  buildPayload: (params = {}) => ({
    goods_commit_id: params.goods_commit_id ?? params.goodsCommitId,
    goods_id: params.goods_id ?? params.goodsId,
  }),
  normalize: (raw) => ({
    success: isSuccessfulResponse(raw, WRITE_SUCCESS_RULE),
    raw,
  }),
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishSubmitError,
};

export const GOODS_PUBLISH_DELETE_DRAFT = {
  name: 'goods.publish.delete_draft',
  readOnly: false,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/v2/mms/edit/commit/delete',
  buildPayload: (params = {}) => ({
    goods_commit_id: params.goods_commit_id ?? params.goodsCommitId,
    goods_id: params.goods_id ?? params.goodsId,
  }),
  normalize: (raw) => ({
    success: isSuccessfulResponse(raw, WRITE_SUCCESS_RULE),
    raw,
  }),
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_UPLOAD_SIGNATURE = {
  name: 'goods.publish.upload_signature',
  readOnly: false,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/galerie/business/get_signature',
  buildPayload: (params = {}) => ({
    bucket_tag: params.bucket_tag ?? params.bucketTag ?? 'mms-material-img',
  }),
  normalize: (raw) => ({
    signature: String(raw?.result?.signature ?? raw?.signature ?? '').trim(),
  }),
  redactRaw: redactSignatureRaw,
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_SIZE_SPEC_CLASS = {
  name: 'goods.publish.size_spec_class',
  readOnly: true,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/forward/cabernet/mms/sizespec/query/class/id/cat',
  buildPayload: (params = {}) => ({ cat_id: Number(params.cat_id ?? params.catId) }),
  normalize: (raw) => ({
    leafClassId: toOptionalPositiveNumber(raw?.result?.leaf_class_id),
    raw,
  }),
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_SIZE_SPEC_META = {
  name: 'goods.publish.size_spec_meta',
  readOnly: true,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/forward/cabernet/mms/sizespec/query/meta',
  buildPayload: (params = {}) => ({ class_id: Number(params.class_id ?? params.classId) }),
  normalize: (raw) => ({
    groups: Array.isArray(raw?.result?.groups) ? raw.result.groups : [],
    raw,
  }),
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_SIZE_SPEC_POST = {
  name: 'goods.publish.size_spec_post',
  readOnly: false,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/forward/cabernet/mms/sizespec/action/post',
  buildPayload: (params = {}) => params.payload ?? params,
  normalize: (raw) => ({
    sizeSpecId: toOptionalPositiveNumber(raw?.result),
    raw,
  }),
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_PUBLISH_COST_TEMPLATE_LIST = {
  name: 'goods.publish.cost_template_list',
  readOnly: true,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/express_inf/cost_template/get_list',
  buildPayload: () => ({}),
  normalize: (raw) => ({
    templates: raw?.cost_template_list ?? raw?.result?.cost_template_list ?? raw?.result?.list ?? [],
    raw,
  }),
  successRule: (raw) => Array.isArray(raw?.cost_template_list ?? raw?.result?.cost_template_list ?? raw?.result?.list),
  errorMapper: mapPublishBusinessError,
};
