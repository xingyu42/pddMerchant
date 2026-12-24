import { PddCliError, ExitCodes, responseShapeError } from '../../infra/errors.js';
import { PDD_HOME } from '../auth-state.js';
import { mapPublishBusinessError } from './goods-publish.js';
import { normalizeWriteResult, WRITE_SUCCESS_RULE } from '../response-interpreter.js';

const POSITIVE_INT_STRING_RE = /^[1-9]\d*$/;

function parsePositiveIdString(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return POSITIVE_INT_STRING_RE.test(trimmed) ? trimmed : null;
  }
  return null;
}

function toPayloadId(value, field, endpoint) {
  const id = parsePositiveIdString(value);
  if (!id) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: `${endpoint}: missing or invalid parameter ${field}`,
      hint: `请提供有效的正整数 ${field}`,
      detail: { endpoint, field },
      exitCode: ExitCodes.USAGE,
    });
  }
  const numeric = Number(id);
  return Number.isSafeInteger(numeric) ? numeric : id;
}

function toOptionalTimestamp(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

// 草稿接口统一设置 readOnly: false，绕开 session-read-cache 防止读到陈旧草稿态。
export const GOODS_DRAFT_LIST = {
  name: 'goods.draft.list',
  readOnly: false,
  strategy: 'page-api',
  method: 'POST',
  fixtureListKey: 'result.list',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/v2/mms/query/commit/list',
  buildPayload: (params = {}) => {
    const page = Number.isInteger(params.page) && params.page > 0 ? params.page : 1;
    const size = Number.isInteger(params.size) && params.size > 0 ? params.size : 20;
    const payload = {
      check_status: Number.isInteger(params.check_status) ? params.check_status : 0,
      start: (page - 1) * size,
      length: size,
    };
    const goodsId = params.goods_id ?? params.goodsId;
    if (goodsId != null && String(goodsId).trim() !== '') {
      payload.goods_id = toPayloadId(goodsId, 'goods_id', 'goods.draft.list');
    }
    return payload;
  },
  normalize: (raw) => {
    const result = raw?.result;
    if (!result || typeof result !== 'object' || Array.isArray(result)
      || !Array.isArray(result.list) || !Number.isFinite(Number(result.total))) {
      throw responseShapeError('goods.draft.list', 'result.total/result.list');
    }
    return {
      total: Number(result.total),
      drafts: result.list.map((item) => ({
        goods_commit_id: parsePositiveIdString(item?.id ?? item?.goods_commit_id),
        goods_id: parsePositiveIdString(item?.goods_id ?? item?.goodsId),
        goods_name: typeof item?.goods_name === 'string' ? item.goods_name : '',
        check_status: typeof item?.check_status === 'number' ? item.check_status : null,
        cat_id: parsePositiveIdString(item?.cat_id ?? item?.catId),
        goods_sn: typeof item?.goods_sn === 'string' && item.goods_sn.trim() ? item.goods_sn.trim() : null,
        out_goods_sn: typeof item?.out_goods_sn === 'string' ? item.out_goods_sn : '',
        updated_at: toOptionalTimestamp(item?.updated_at),
        submit_time: toOptionalTimestamp(item?.submit_time),
        checked_time: toOptionalTimestamp(item?.checked_time),
        reject_comment: typeof item?.reject_comment === 'string' && item.reject_comment.trim()
          ? item.reject_comment.trim()
          : null,
      })),
      raw,
    };
  },
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};

export const GOODS_DRAFT_DELETE = {
  name: 'goods.draft.delete',
  readOnly: false,
  strategy: 'page-api',
  method: 'POST',
  nav: { url: PDD_HOME },
  apiUrl: '/glide/v2/mms/edit/commit/delete',
  buildPayload: (params = {}) => ({
    // 线上接口必须同时传入 goods_commit_id 与 goods_id，仅传 goods_commit_id 会返回 HTTP 500。
    goods_commit_id: toPayloadId(params.goods_commit_id ?? params.goodsCommitId, 'goods_commit_id', 'goods.draft.delete'),
    goods_id: toPayloadId(params.goods_id ?? params.goodsId, 'goods_id', 'goods.draft.delete'),
  }),
  normalize: (raw) => {
    const base = normalizeWriteResult(raw);
    const deletedFlag = raw?.result?.commit_deleted ?? raw?.commit_deleted ?? null;
    return {
      ...base,
      commit_deleted: typeof deletedFlag === 'number' ? deletedFlag : null,
    };
  },
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapPublishBusinessError,
};
