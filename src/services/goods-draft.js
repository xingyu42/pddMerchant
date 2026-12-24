import { GOODS_DRAFT_DELETE, GOODS_DRAFT_LIST } from '../adapter/endpoints/goods-draft.js';
import {
  GOODS_PUBLISH_COMMIT_DETAIL,
  GOODS_PUBLISH_COST_TEMPLATE_LIST,
  GOODS_PUBLISH_EDIT_DRAFT,
  GOODS_PUBLISH_QUERY_DECORATION,
  GOODS_PUBLISH_TEMPLATE,
} from '../adapter/endpoints/goods-publish.js';
import { createLiveMerchantDraftEditor } from '../adapter/goods-publish/merchant-draft-editor.js';
import { assertNoLoginRedirect } from '../adapter/goods-publish/risk-detector.js';
import { createWriteThrottle } from '../adapter/goods-publish/write-throttle.js';
import { runEndpoint } from '../adapter/run-endpoint.js';
import { ExitCodes, PddCliError } from '../infra/errors.js';
import { mallIdOf } from './views/_shared.js';
import {
  DRAFT_TITLE_MAX_WIDTH,
  measureDraftTitleWidth,
  toDraftDeleteView,
  toDraftDetailView,
  toDraftListView,
  toDraftSubmitView,
  toDraftUpdateView,
} from './views/goods-draft.js';

const FATAL_READ_ERROR_CODES = new Set(['E_AUTH_EXPIRED', 'E_RATE_LIMIT', 'E_ABORTED', 'E_TIMEOUT']);

export { measureDraftTitleWidth };

function isFatalReadError(err, signal) {
  return Boolean(signal?.aborted) || err?.name === 'AbortError' || FATAL_READ_ERROR_CODES.has(err?.code);
}

function formatFenAsYuanString(fen) {
  const num = typeof fen === 'number' ? fen : Number(fen);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: '草稿金额字段无效，无法安全构造编辑请求',
      detail: { issue: 'draft_price_invalid' },
      exitCode: ExitCodes.BUSINESS,
    });
  }
  const big = BigInt(num);
  const whole = big / 100n;
  const frac = (big % 100n).toString().padStart(2, '0');
  return `${whole}.${frac}`;
}

function assertValidTitleWidth(title) {
  const trimmed = typeof title === 'string' ? title.trim() : '';
  if (!trimmed) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: '草稿标题为空，已阻止操作',
      detail: { issue: 'title_empty', title_width: 0, title_limit: DRAFT_TITLE_MAX_WIDTH },
      exitCode: ExitCodes.BUSINESS,
    });
  }
  const width = measureDraftTitleWidth(trimmed);
  if (width > DRAFT_TITLE_MAX_WIDTH) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: `商品标题过长（宽度 ${width}/${DRAFT_TITLE_MAX_WIDTH}），请缩短后重试`,
      hint: `ASCII 字符计 1、中文及全角字符计 2，上限 ${DRAFT_TITLE_MAX_WIDTH}；可用 pdd goods draft update --title 修改`,
      detail: { issue: 'title_too_long', title_width: width, title_limit: DRAFT_TITLE_MAX_WIDTH },
      exitCode: ExitCodes.BUSINESS,
    });
  }
  return { title: trimmed, width };
}

function buildEndpointCtx(ctx) {
  return {
    client: ctx.client,
    signal: ctx.signal,
    deadlineAt: ctx.deadlineAt,
    clock: ctx.runtime?.clock ?? ctx.clock,
    log: ctx.log,
  };
}

function createDraftWriteThrottle(ctx) {
  const clock = ctx.runtime?.clock ?? ctx.clock;
  return createWriteThrottle({
    tokensPerMinute: ctx.runtimeConfig?.writeRateTokensPerMinute ?? 20,
    mode: ctx.runtime?.mode ?? 'live',
    now: clock?.now,
    sleep: clock?.sleep,
  });
}

function createDraftEditor(ctx) {
  return createLiveMerchantDraftEditor({
    endpoint: ctx.client,
    writeRateTokensPerMinute: ctx.runtimeConfig?.writeRateTokensPerMinute ?? 20,
    mode: ctx.runtime?.mode ?? 'live',
    clock: ctx.runtime?.clock ?? ctx.clock,
    log: ctx.log,
  });
}

async function resolveDraftTarget(ctx, { goodsId, commitId }) {
  const normalizedGoodsId = String(goodsId).trim();
  if (commitId != null && String(commitId).trim() !== '') {
    return {
      goodsId: normalizedGoodsId,
      goodsCommitId: String(commitId).trim(),
      xhrCount: 0,
    };
  }
  const endpointCtx = buildEndpointCtx(ctx);
  const listResult = await runEndpoint(ctx.page, GOODS_DRAFT_LIST, {
    goods_id: normalizedGoodsId,
    page: 1,
    size: 20,
    check_status: 0,
  }, endpointCtx);
  const matches = (listResult?.drafts ?? []).filter(
    (item) => item?.goods_id === normalizedGoodsId && item?.goods_commit_id,
  );
  if (matches.length === 0) {
    throw new PddCliError({
      code: 'E_NOT_FOUND',
      message: `草稿箱中未找到商品 ${normalizedGoodsId}`,
      hint: '执行 pdd goods draft list 查看可用草稿，或显式传入 --commit-id',
      detail: { issue: 'draft_not_found', goods_id: normalizedGoodsId },
      exitCode: ExitCodes.BUSINESS,
    });
  }
  if (matches.length > 1) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: `商品 ${normalizedGoodsId} 对应多条草稿，无法唯一确定`,
      hint: '请通过 --commit-id 指定要操作的草稿 ID',
      detail: {
        issue: 'ambiguous_draft',
        goods_id: normalizedGoodsId,
        commit_ids: matches.map((item) => item.goods_commit_id),
      },
      exitCode: ExitCodes.BUSINESS,
    });
  }
  return {
    goodsId: normalizedGoodsId,
    goodsCommitId: matches[0].goods_commit_id,
    xhrCount: 1,
  };
}

async function readDraftDetail(ctx, { goodsId, goodsCommitId }) {
  const resp = await runEndpoint(ctx.page, GOODS_PUBLISH_COMMIT_DETAIL, {
    goods_commit_id: goodsCommitId,
    goods_id: goodsId,
  }, buildEndpointCtx(ctx));
  if (!resp?.detail || typeof resp.detail !== 'object') {
    throw new PddCliError({
      code: 'E_NOT_FOUND',
      message: `未能读取草稿 ${goodsId}（commit ${goodsCommitId}）详情`,
      hint: '确认 goods_id 与 goods_commit_id 属于当前店铺草稿箱',
      detail: { issue: 'draft_detail_missing', goods_id: goodsId, goods_commit_id: goodsCommitId },
      exitCode: ExitCodes.BUSINESS,
    });
  }
  return resp.detail;
}

export async function listDraftsView(ctx, { goodsId = null, page = 1, size = 20 } = {}) {
  const result = await runEndpoint(ctx.page, GOODS_DRAFT_LIST, {
    goods_id: goodsId,
    page,
    size,
    check_status: 0,
  }, buildEndpointCtx(ctx));
  return {
    data: toDraftListView({
      drafts: result?.drafts ?? [],
      total: result?.total ?? 0,
      mallId: mallIdOf(ctx),
      filteredGoodsId: goodsId,
    }),
    meta: { xhr_count: 1 },
  };
}

export async function getDraftDetailView(ctx, { goodsId, commitId = null } = {}) {
  const target = await resolveDraftTarget(ctx, { goodsId, commitId });
  const detail = await readDraftDetail(ctx, target);
  let xhrCount = target.xhrCount + 1;
  let decorationFloorCount = null;
  try {
    const deco = await runEndpoint(ctx.page, GOODS_PUBLISH_QUERY_DECORATION, {
      goods_commit_id: target.goodsCommitId,
      goods_id: target.goodsId,
    }, buildEndpointCtx(ctx));
    xhrCount += 1;
    decorationFloorCount = Array.isArray(deco?.floorList) ? deco.floorList.length : 0;
  } catch (err) {
    xhrCount += 1;
    if (isFatalReadError(err, ctx.signal)) throw err;
  }
  return {
    data: toDraftDetailView({
      goodsId: target.goodsId,
      goodsCommitId: target.goodsCommitId,
      detail,
      decorationFloorCount,
      mallId: mallIdOf(ctx),
    }),
    meta: { xhr_count: xhrCount },
  };
}

export async function submitExistingDraft(ctx, { goodsId, commitId = null, confirm = false } = {}) {
  const target = await resolveDraftTarget(ctx, { goodsId, commitId });
  const detail = await readDraftDetail(ctx, target);
  const xhrCount = target.xhrCount + 1;

  // 预演与 --confirm 均前置拦截超长标题与登录重定向。
  const { title: goodsName, width: titleWidth } = assertValidTitleWidth(detail?.goods_name);
  await assertNoLoginRedirect(ctx.page, { phase: 'submit:before' });

  if (!confirm) {
    return {
      data: toDraftSubmitView({
        goodsId: target.goodsId,
        goodsCommitId: target.goodsCommitId,
        goodsName,
        titleWidth,
        dryRun: true,
        mallId: mallIdOf(ctx),
      }),
      meta: { xhr_count: xhrCount },
    };
  }

  const editor = createDraftEditor(ctx);
  const submit = await editor.submitDraft(
    { goodsCommitId: target.goodsCommitId, goodsId: target.goodsId },
    {
      page: ctx.page,
      client: ctx.client,
      signal: ctx.signal,
      deadlineAt: ctx.deadlineAt,
      clock: ctx.runtime?.clock ?? ctx.clock,
      log: ctx.log,
    },
  );
  if (!submit || submit.success !== true) {
    throw new PddCliError({
      code: 'E_GENERAL',
      message: '提交草稿未确认成功',
      detail: { issue: 'draft_submit_unconfirmed', goods_id: target.goodsId, goods_commit_id: target.goodsCommitId },
      exitCode: ExitCodes.GENERAL,
    });
  }
  return {
    data: toDraftSubmitView({
      goodsId: target.goodsId,
      goodsCommitId: target.goodsCommitId,
      goodsName,
      titleWidth,
      dryRun: false,
      submit,
      mallId: mallIdOf(ctx),
    }),
    meta: { xhr_count: xhrCount + 1 },
  };
}

export async function deleteExistingDraft(ctx, { goodsId, commitId = null, confirm = false } = {}) {
  const target = await resolveDraftTarget(ctx, { goodsId, commitId });
  const detail = await readDraftDetail(ctx, target);
  const xhrCount = target.xhrCount + 1;
  const goodsName = typeof detail?.goods_name === 'string' ? detail.goods_name : '';

  if (!confirm) {
    return {
      data: toDraftDeleteView({
        goodsId: target.goodsId,
        goodsCommitId: target.goodsCommitId,
        goodsName,
        dryRun: true,
        mallId: mallIdOf(ctx),
      }),
      meta: { xhr_count: xhrCount },
    };
  }

  const throttle = createDraftWriteThrottle(ctx);
  const deleted = await throttle.run('draft.delete', () => runEndpoint(ctx.page, GOODS_DRAFT_DELETE, {
    goods_commit_id: target.goodsCommitId,
    goods_id: target.goodsId,
  }, buildEndpointCtx(ctx)), ctx.signal);

  const ok = deleted?.success === true && (deleted.commit_deleted == null || deleted.commit_deleted === 1);
  if (!ok) {
    throw new PddCliError({
      code: 'E_GENERAL',
      message: '删除草稿未确认成功',
      detail: { issue: 'draft_delete_unconfirmed', goods_id: target.goodsId, goods_commit_id: target.goodsCommitId },
      exitCode: ExitCodes.GENERAL,
    });
  }
  return {
    data: toDraftDeleteView({
      goodsId: target.goodsId,
      goodsCommitId: target.goodsCommitId,
      goodsName,
      dryRun: false,
      deleted,
      mallId: mallIdOf(ctx),
    }),
    meta: { xhr_count: xhrCount + 1 },
  };
}

function encodeSavedPropertyForEdit(prop) {
  const entry = {
    template_module_id: prop.template_module_id,
    template_pid: prop.template_pid,
    pid: prop.pid,
    ref_pid: prop.ref_pid,
    vid: prop.vid ?? null,
    value: prop.value ?? '',
    v_value: prop.v_value ?? prop.value ?? '',
    content: prop.content ?? prop.v_value ?? prop.value ?? '',
    table_info_dto: prop.table_info_dto ?? prop.table_info_vo ?? null,
  };
  if (prop.spec_id != null) entry.spec_id = prop.spec_id;
  if (prop.img_url) entry.img_url = prop.img_url;
  return entry;
}

function roundtripError(issue, message, detail = {}) {
  return new PddCliError({
    code: 'E_BUSINESS',
    message,
    hint: '草稿回查数据不足以安全重构编辑请求，已在写入前停止',
    detail: { issue, ...detail },
    exitCode: ExitCodes.BUSINESS,
  });
}

function toPayloadNumericOrStringId(id) {
  const text = String(id).trim();
  const numeric = Number(text);
  return Number.isSafeInteger(numeric) ? numeric : text;
}

function rebuildGalleryForEdit(detail) {
  const rawGalleries = Array.isArray(detail?.galleries)
    ? detail.galleries
    : (Array.isArray(detail?.gallery) ? detail.gallery : []);
  const carousel = rawGalleries
    .filter((item) => item && typeof item.url === 'string' && item.url.trim() !== '' && (item.type == null || Number(item.type) === 1))
    .map((item) => ({
      url: item.url,
      type: 1,
      width: Number.isFinite(Number(item.width)) && Number(item.width) > 0 ? Number(item.width) : 0,
      height: Number.isFinite(Number(item.height)) && Number(item.height) > 0 ? Number(item.height) : 0,
    }));
  if (carousel.length === 0) {
    throw roundtripError('draft_gallery_missing', '草稿缺少可用轮播图，无法安全回写');
  }
  return carousel;
}

function rebuildSkusForEdit(detail) {
  const rawSkus = Array.isArray(detail?.sku)
    ? detail.sku
    : (Array.isArray(detail?.skus) ? detail.skus : []);
  if (rawSkus.length === 0) {
    throw roundtripError('draft_skus_missing', '草稿缺少 SKU 信息，无法安全回写');
  }
  return rawSkus.map((sku) => {
    const singleFen = sku?.price;
    const groupFen = sku?.multi_price;
    return {
      id: sku?.id ?? 0,
      limit_quantity: sku?.limit_quantity ?? 999999,
      out_sku_sn: sku?.out_sku_sn ?? '',
      is_onsale: sku?.is_onsale ?? 1,
      pre_sale_time: sku?.pre_sale_time ?? 0,
      is_sku_group_pre_sale: sku?.is_sku_group_pre_sale ?? 0,
      price: singleFen,
      multi_price: groupFen,
      price_in_yuan: formatFenAsYuanString(singleFen),
      multi_price_in_yuan: formatFenAsYuanString(groupFen),
      quantity_delta: sku?.quantity_delta ?? 0,
      quantity: sku?.quantity ?? 0,
      thumb_url: typeof sku?.thumb_url === 'string' ? sku.thumb_url : '',
      weight: sku?.weight ?? 0,
      spec: Array.isArray(sku?.spec) ? sku.spec : [],
    };
  });
}

function buildDraftUpdatePayload({ target, detail, template, nextTitle, nextCostTemplateId }) {
  if (!detail?.cat_id || !Array.isArray(detail?.cat_ids) || !Array.isArray(detail?.cats)) {
    throw roundtripError('draft_category_missing', '草稿缺少完整类目信息，无法安全回写');
  }
  if (!template?.savedProperties?.ok) {
    throw roundtripError('draft_properties_missing', '未能读取草稿已存属性模板，无法安全回写');
  }
  const marketPriceFen = detail?.market_price;
  const marketPriceInYuan = formatFenAsYuanString(marketPriceFen);
  const processingCharges = Number.isSafeInteger(detail?.processing_charges) && detail.processing_charges >= 0
    ? detail.processing_charges
    : 0;
  const savedProps = Array.isArray(template.savedProperties.all) && template.savedProperties.all.length > 0
    ? template.savedProperties.all
    : (template.savedProperties.regular ?? []);
  const groups = detail?.groups && typeof detail.groups === 'object' ? { ...detail.groups } : {};
  if (groups.community_group_buying === undefined) {
    groups.community_group_buying = detail?.community_group_buying ?? 0;
  }

  return {
    goods_id: toPayloadNumericOrStringId(target.goodsId),
    goods_commit_id: toPayloadNumericOrStringId(target.goodsCommitId),
    check_status: detail?.check_status ?? 0,
    goods_name: nextTitle,
    goods_desc: typeof detail?.goods_desc === 'string' && detail.goods_desc.trim() ? detail.goods_desc : nextTitle,
    cat_id: detail.cat_id,
    cat_ids: detail.cat_ids,
    cats: detail.cats,
    gallery: rebuildGalleryForEdit(detail),
    goods_properties: savedProps.map(encodeSavedPropertyForEdit),
    skus: rebuildSkusForEdit(detail),
    groups,
    market_price_in_yuan: marketPriceInYuan,
    market_price: marketPriceFen,
    cost_template_id: toPayloadNumericOrStringId(nextCostTemplateId),
    ...(detail?.two_pieces_discount != null ? { two_pieces_discount: detail.two_pieces_discount } : {}),
    shipment_limit_second: detail?.shipment_limit_second ?? 172800,
    goods_type: detail?.goods_type ?? 1,
    is_refundable: detail?.is_refundable ?? 1,
    second_hand: detail?.second_hand ?? 0,
    propertys_tid: template?.propertysTid ?? null,
    size_spec_id: detail?.size_spec_id ?? null,
    ...(detail?.size_spec_id != null && detail?.size_parent_spec_id != null
      ? {
          size_parent_spec_id: detail.size_parent_spec_id,
          is_size_change_casually: detail?.is_size_change_casually ?? 0,
        }
      : {}),
    is_size_spec_sync_detail: detail?.is_size_spec_sync_detail ?? 0,
    is_draft: detail?.is_draft ?? false,
    is_pre_sale: detail?.is_pre_sale ?? 0,
    is_customs: detail?.is_customs ?? 0,
    country_id: String(detail?.country_id ?? '0'),
    origin_country_id: detail?.origin_country_id ?? 0,
    processing_charges: processingCharges,
    processing_charges_in_yuan: formatFenAsYuanString(processingCharges),
    processing_charges_type: detail?.processing_charges_type ?? 0,
    is_auto_save: false,
  };
}

async function assertCostTemplateExists(ctx, requestedId) {
  const result = await runEndpoint(ctx.page, GOODS_PUBLISH_COST_TEMPLATE_LIST, {}, buildEndpointCtx(ctx));
  const templates = result?.templates ?? [];
  const target = String(requestedId).trim();
  const found = templates.some((tpl) => String(tpl?.id ?? tpl?.cost_template_id ?? tpl?.costTemplateId ?? '') === target);
  if (!found) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: `运费模板不存在: ${target}`,
      hint: '运行 pdd goods templates 查看可用运费模板 ID',
      detail: { cost_template_id: target },
      exitCode: ExitCodes.USAGE,
    });
  }
}

export async function updateExistingDraft(ctx, {
  goodsId,
  commitId = null,
  title = undefined,
  costTemplateId = undefined,
  confirm = false,
} = {}) {
  const hasTitle = title !== undefined;
  const hasCostTemplate = costTemplateId !== undefined && costTemplateId !== null && String(costTemplateId).trim() !== '';
  if (!hasTitle && !hasCostTemplate) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: '请至少指定一个要修改的草稿字段（--title 或 --cost-template）',
      hint: '示例：pdd goods draft update --goods-id <id> --title "新标题" --confirm',
      exitCode: ExitCodes.USAGE,
    });
  }

  const validatedTitle = hasTitle ? assertValidTitleWidth(title) : null;
  const target = await resolveDraftTarget(ctx, { goodsId, commitId });
  const endpointCtx = buildEndpointCtx(ctx);
  let xhrCount = target.xhrCount;

  const detail = await readDraftDetail(ctx, target);
  xhrCount += 1;

  if (hasCostTemplate) {
    await assertCostTemplateExists(ctx, costTemplateId);
    xhrCount += 1;
  }

  const catId = detail?.cat_id;
  if (!catId) throw roundtripError('draft_category_missing', '草稿缺少类目 ID，无法读取属性模板');
  const template = await runEndpoint(ctx.page, GOODS_PUBLISH_TEMPLATE, {
    cat_id: catId,
    goods_commit_id: target.goodsCommitId,
    goods_id: target.goodsId,
  }, endpointCtx);
  xhrCount += 1;

  const nextTitle = validatedTitle ? validatedTitle.title : String(detail?.goods_name ?? '');
  const nextTitleWidth = validatedTitle ? validatedTitle.width : measureDraftTitleWidth(nextTitle);
  const nextCostTemplateId = hasCostTemplate ? String(costTemplateId).trim() : String(detail?.cost_template_id ?? '');
  if (!nextCostTemplateId) {
    throw roundtripError('draft_cost_template_missing', '草稿缺少运费模板 ID，无法安全回写');
  }

  const changedFields = [];
  if (hasTitle) changedFields.push('标题');
  if (hasCostTemplate) changedFields.push('运费模板');

  const payload = buildDraftUpdatePayload({
    target,
    detail,
    template,
    nextTitle,
    nextCostTemplateId,
  });

  if (!confirm) {
    return {
      data: toDraftUpdateView({
        goodsId: target.goodsId,
        goodsCommitId: target.goodsCommitId,
        goodsName: nextTitle,
        titleWidth: nextTitleWidth,
        costTemplateId: nextCostTemplateId,
        changedFields,
        dryRun: true,
        mallId: mallIdOf(ctx),
      }),
      meta: { xhr_count: xhrCount },
    };
  }

  const throttle = createDraftWriteThrottle(ctx);
  await throttle.run('draft.update', () => runEndpoint(ctx.page, GOODS_PUBLISH_EDIT_DRAFT, {
    goods_commit_id: target.goodsCommitId,
    goods_id: target.goodsId,
    payload,
  }, endpointCtx), ctx.signal);
  xhrCount += 1;

  const afterDetail = await readDraftDetail(ctx, target);
  xhrCount += 1;
  const afterSkus = Array.isArray(afterDetail?.sku)
    ? afterDetail.sku
    : (Array.isArray(afterDetail?.skus) ? afterDetail.skus : []);
  const issues = [];
  if (String(afterDetail?.goods_name ?? '') !== nextTitle) issues.push('title_mismatch');
  if (String(afterDetail?.cost_template_id ?? '') !== nextCostTemplateId) issues.push('cost_template_mismatch');
  if (afterSkus.length < payload.skus.length) issues.push('sku_count_dropped');
  if (issues.length > 0) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: `草稿更新后回查不一致: ${issues.join('; ')}`,
      hint: '请用 pdd goods draft get 检查草稿状态后重试',
      detail: { issue: 'draft_update_verification_failed', issues },
      exitCode: ExitCodes.BUSINESS,
    });
  }

  return {
    data: toDraftUpdateView({
      goodsId: target.goodsId,
      goodsCommitId: target.goodsCommitId,
      goodsName: nextTitle,
      titleWidth: nextTitleWidth,
      costTemplateId: nextCostTemplateId,
      changedFields,
      dryRun: false,
      verified: { ok: true, skuCount: afterSkus.length },
      mallId: mallIdOf(ctx),
    }),
    meta: { xhr_count: xhrCount },
  };
}
