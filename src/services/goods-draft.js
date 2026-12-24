import { isDeepStrictEqual } from 'node:util';
import {
  buildMediaComparisonKey,
  encodeSpecModulePropertyEntry,
  galleryIssues,
  galleryType,
  isFatalReadError,
  matchesSpecs,
  targetMatches,
  validPositiveId,
  validSpecProperty,
} from '../adapter/goods-publish/draft-integrity.js';
import {
  buildEditGalleryItem,
  buildEditPayloadEnvelope,
  buildEditSkuEntry,
  toEditPayloadId,
} from '../adapter/goods-publish/api-payload-builder.js';
import { GOODS_DRAFT_DELETE, GOODS_DRAFT_LIST } from '../adapter/endpoints/goods-draft.js';
import {
  GOODS_PUBLISH_COMMIT_DETAIL,
  GOODS_PUBLISH_COST_TEMPLATE_LIST,
  GOODS_PUBLISH_EDIT_DRAFT,
  GOODS_PUBLISH_QUERY_DECORATION,
  GOODS_PUBLISH_TEMPLATE,
} from '../adapter/endpoints/goods-publish.js';
import { submitMerchantDraft } from '../adapter/goods-publish/merchant-draft-editor.js';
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

async function resolveDraftTarget(ctx, { goodsId, commitId }) {
  const normalizedGoodsId = String(goodsId).trim();
  if (commitId != null && String(commitId).trim() !== '') {
    return {
      goodsId: normalizedGoodsId,
      goodsCommitId: String(commitId).trim(),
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
  const detail = resp.detail;
  if (!targetMatches(detail, goodsId, goodsCommitId)) {
    throw new PddCliError({
      code: 'E_BUSINESS', message: '回查的草稿与请求目标不一致',
      detail: { issue: 'draft_target_mismatch' }, exitCode: ExitCodes.BUSINESS,
    });
  }
  return detail;
}

function countedDraftCommand(run) {
  return async (ctx, options) => {
    let count = 0;
    const base = ctx.client;
    const method = ['call', 'execute'].find(name => typeof base?.[name] === 'function');
    const client = method ? Object.create(base, {
      [method]: {
        value(...args) {
          count += 1;
          return base[method](...args);
        },
      },
    }) : base;
    try {
      const result = await run({ ...ctx, client }, options);
      return { ...result, meta: { xhr_count: count } };
    } catch (err) {
      if (err instanceof Error) err.xhrCount = count;
      throw err;
    }
  };
}

export const listDraftsView = countedDraftCommand(listDrafts);
export const getDraftDetailView = countedDraftCommand(getDraft);
export const submitExistingDraft = countedDraftCommand(submitDraft);
export const deleteExistingDraft = countedDraftCommand(deleteDraft);
export const updateExistingDraft = countedDraftCommand(updateDraft);

async function listDrafts(ctx, { goodsId = null, page = 1, size = 20 } = {}) {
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
  };
}

async function getDraft(ctx, { goodsId, commitId = null } = {}) {
  const target = await resolveDraftTarget(ctx, { goodsId, commitId });
  const detail = await readDraftDetail(ctx, target);
  let decorationFloorCount = null;
  try {
    const deco = await runEndpoint(ctx.page, GOODS_PUBLISH_QUERY_DECORATION, {
      goods_commit_id: target.goodsCommitId,
      goods_id: target.goodsId,
    }, buildEndpointCtx(ctx));
    decorationFloorCount = Array.isArray(deco?.floorList) ? deco.floorList.length : 0;
  } catch (err) {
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
  };
}

async function submitDraft(ctx, { goodsId, commitId = null, confirm = false } = {}) {
  const target = await resolveDraftTarget(ctx, { goodsId, commitId });
  const detail = await readDraftDetail(ctx, target);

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
    };
  }

  const submit = await submitMerchantDraft(
    { goodsCommitId: target.goodsCommitId, goodsId: target.goodsId },
    {
      page: ctx.page,
      client: ctx.client,
      signal: ctx.signal,
      deadlineAt: ctx.deadlineAt,
      clock: ctx.runtime?.clock ?? ctx.clock,
      effectiveLog: ctx.log,
      throttle: createDraftWriteThrottle(ctx),
      checkRisk: assertNoLoginRedirect,
      skipBeforeCheck: true,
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
  };
}

async function deleteDraft(ctx, { goodsId, commitId = null, confirm = false } = {}) {
  const target = await resolveDraftTarget(ctx, { goodsId, commitId });
  const detail = await readDraftDetail(ctx, target);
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
  };
}

function encodeSavedPropertyForEdit(prop) {
  if (prop?.source === 'spec_module') {
    return encodeSpecModulePropertyEntry({
      templateModuleId: prop.template_module_id,
      templatePid: prop.template_pid,
      pid: prop.pid,
      refPid: prop.ref_pid,
      vid: prop.vid,
      value: prop.value,
      valueUnit: prop.value_unit,
      parentSpecId: prop.parent_spec_id,
      specId: prop.spec_id,
      note: prop.note,
      imgUrl: prop.img_url,
      groupId: prop.group_id,
    });
  }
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

function draftSkus(detail) {
  return Array.isArray(detail?.sku)
    ? detail.sku
    : (Array.isArray(detail?.skus) ? detail.skus : []);
}

function skuCombination(sku) {
  const spec = sku?.spec ?? [];
  if (!Array.isArray(spec) || spec.some(item => !validPositiveId(item?.parent_id) || !validPositiveId(item?.spec_id))) return null;
  return spec.map(item => `${item.parent_id}:${item.spec_id}`).sort().join('|');
}

function collectSkuSpecKeys(detail, hasSavedSpecs) {
  const keys = new Set();
  const rawSkus = draftSkus(detail);
  for (const sku of rawSkus) {
    const combination = skuCombination(sku);
    if (combination === null || (!combination && (hasSavedSpecs || rawSkus.length > 1 || detail.size_parent_spec_id))) {
      throw roundtripError('draft_sku_spec_invalid', '草稿 SKU 规格信息不完整');
    }
    for (const item of sku.spec ?? []) keys.add(`${item.parent_id}:${item.spec_id}`);
  }
  return keys;
}

function collectSavedSpecKeys(savedSpecList) {
  const keys = new Set();
  if (!Array.isArray(savedSpecList)) return keys;
  for (const prop of savedSpecList) {
    if (prop?.parent_spec_id != null && prop?.spec_id != null) {
      keys.add(`${prop.parent_spec_id}:${prop.spec_id}`);
    }
  }
  return keys;
}

function missingSpecKeys(expectedKeys, actualKeys) {
  const missing = [];
  for (const key of expectedKeys) {
    if (!actualKeys.has(key)) missing.push(key);
  }
  return missing;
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

function draftGallery(detail) {
  return Array.isArray(detail?.galleries)
    ? detail.galleries
    : (Array.isArray(detail?.gallery) ? detail.gallery : []);
}

function rebuildGalleryForEdit(detail) {
  const items = draftGallery(detail);
  if (items.some(item => ![1, 2].includes(galleryType(item))
    || (item?.file_id != null && item.file_id !== '') || !buildMediaComparisonKey(item?.url))) {
    throw roundtripError('draft_gallery_unsupported', '草稿含未知媒体类型、文件标识或无效图片地址');
  }
  if (!items.some(item => galleryType(item) === 1)) {
    throw roundtripError('draft_gallery_missing', '草稿缺少可用轮播图，无法安全回写');
  }
  return items.map(item => buildEditGalleryItem({
    url: item.url,
    type: galleryType(item),
    width: item.width,
    height: item.height,
    includeDimensions: true,
  }));
}

function sameBucketedMultiset(expected, actual, keyOf, matches) {
  if (expected.length !== actual.length) return false;
  const buckets = new Map();
  for (const row of actual) {
    const key = keyOf(row);
    if (key === null) return false;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = [];
      buckets.set(key, bucket);
    }
    bucket.push(row);
  }
  for (const item of expected) {
    const key = keyOf(item);
    const bucket = key === null ? null : buckets.get(key);
    const index = bucket ? bucket.findIndex(row => matches(item, row)) : -1;
    if (index < 0) return false;
    bucket.splice(index, 1);
  }
  return true;
}

const SKU_COMPARE_FIELDS = ['price', 'multi_price', 'quantity', 'quantity_delta', 'is_onsale'];
const REGULAR_PROP_COMPARE_FIELDS = [
  'template_module_id', 'template_pid', 'pid', 'ref_pid', 'vid', 'value', 'v_value', 'content', 'value_unit',
];

function sameSkus(expected, actual) {
  return sameBucketedMultiset(
    expected,
    actual,
    row => (row ? skuCombination(row) : null),
    (sku, row) => (!validPositiveId(sku.id) || String(row.id) === String(sku.id))
      && SKU_COMPARE_FIELDS.every(field => String(row[field] ?? '') === String(sku[field] ?? ''))
      && buildMediaComparisonKey(sku.thumb_url) === buildMediaComparisonKey(row.thumb_url),
  );
}

function sameRegularProperties(expected, actual) {
  return sameBucketedMultiset(
    expected,
    actual,
    row => REGULAR_PROP_COMPARE_FIELDS.map(field => String(row[field] ?? '')).join('\0'),
    (prop, row) => isDeepStrictEqual(row.table_info_dto, prop.table_info_dto),
  );
}

function rebuildSkusForEdit(detail) {
  const rawSkus = draftSkus(detail);
  if (rawSkus.length === 0) {
    throw roundtripError('draft_skus_missing', '草稿缺少 SKU 信息，无法安全回写');
  }
  return rawSkus.map((sku) => {
    const singleFen = sku?.price;
    const groupFen = sku?.multi_price;
    return buildEditSkuEntry({
      id: sku?.id ?? 0,
      limitQuantity: sku?.limit_quantity ?? 999999,
      outSkuSn: sku?.out_sku_sn ?? '',
      isOnsale: sku?.is_onsale ?? 1,
      preSaleTime: sku?.pre_sale_time ?? 0,
      isSkuGroupPreSale: sku?.is_sku_group_pre_sale ?? 0,
      price: singleFen,
      multiPrice: groupFen,
      priceInYuan: formatFenAsYuanString(singleFen),
      multiPriceInYuan: formatFenAsYuanString(groupFen),
      quantityDelta: sku?.quantity_delta ?? 0,
      quantity: sku?.quantity ?? 0,
      thumbUrl: typeof sku?.thumb_url === 'string' ? sku.thumb_url : '',
      weight: sku?.weight ?? 0,
      spec: Array.isArray(sku?.spec) ? sku.spec : [],
    });
  });
}

function assertDraftRoundtripIntegrity({ detail, template, savedRegular, savedSpec }) {
  const savedProps = [...savedRegular, ...savedSpec];
  const savedKeys = collectSavedSpecKeys(savedSpec);
  if (!validPositiveId(template.propertysTid)
    || savedProps.some(prop => ![prop.template_module_id, prop.template_pid, prop.pid].every(validPositiveId))
    || !savedSpec.every(validSpecProperty) || savedKeys.size !== savedSpec.length) {
    throw roundtripError('draft_property_identity_invalid', '草稿属性标识缺失或规格重复');
  }
  const expectedSkuSpecKeys = collectSkuSpecKeys(detail, savedSpec.length > 0);
  const missingBeforeWrite = missingSpecKeys(expectedSkuSpecKeys, savedKeys);
  if (missingBeforeWrite.length > 0) {
    throw roundtripError(
      'draft_spec_properties_missing',
      `草稿已存规格属性缺少 SKU 引用的 ${missingBeforeWrite.length} 项规格，无法安全回写`,
      { missing_spec_keys: missingBeforeWrite },
    );
  }
  return savedProps;
}

function buildDraftUpdatePayload({ target, detail, template, nextTitle, nextCostTemplateId }) {
  if (!detail?.cat_id || !Array.isArray(detail?.cat_ids) || !Array.isArray(detail?.cats)) {
    throw roundtripError('draft_category_missing', '草稿缺少完整类目信息，无法安全回写');
  }
  if (!template?.savedProperties?.ok) {
    throw roundtripError(template?.savedProperties?.issue ?? 'draft_properties_missing', '未能完整读取草稿已存属性模板，无法安全回写');
  }
  const marketPriceFen = detail?.market_price;
  const marketPriceInYuan = formatFenAsYuanString(marketPriceFen);
  const processingCharges = Number.isSafeInteger(detail?.processing_charges) && detail.processing_charges >= 0
    ? detail.processing_charges
    : 0;
  const savedRegular = Array.isArray(template.savedProperties.regular) ? template.savedProperties.regular : [];
  const savedSpec = Array.isArray(template.savedProperties.spec) ? template.savedProperties.spec : [];
  const savedProps = assertDraftRoundtripIntegrity({ detail, template, savedRegular, savedSpec });
  const groups = detail?.groups && typeof detail.groups === 'object' ? { ...detail.groups } : {};
  if (groups.community_group_buying === undefined) {
    groups.community_group_buying = detail?.community_group_buying ?? 0;
  }

  return buildEditPayloadEnvelope({
    goodsId: toEditPayloadId(target.goodsId),
    goodsCommitId: toEditPayloadId(target.goodsCommitId),
    checkStatus: detail?.check_status ?? 0,
    goodsName: nextTitle,
    goodsDesc: typeof detail?.goods_desc === 'string' && detail.goods_desc.trim() ? detail.goods_desc : nextTitle,
    catId: detail.cat_id,
    catIds: detail.cat_ids,
    cats: detail.cats,
    gallery: rebuildGalleryForEdit(detail),
    goodsProperties: savedProps.map(encodeSavedPropertyForEdit),
    skus: rebuildSkusForEdit(detail),
    groups,
    marketPriceInYuan,
    marketPrice: marketPriceFen,
    costTemplateId: toEditPayloadId(nextCostTemplateId),
    twoPiecesDiscount: detail?.two_pieces_discount ?? null,
    shipmentLimitSecond: detail?.shipment_limit_second ?? 172800,
    goodsType: detail?.goods_type ?? 1,
    isRefundable: detail?.is_refundable ?? 1,
    secondHand: detail?.second_hand ?? 0,
    propertysTid: template?.propertysTid ?? null,
    sizeSpecId: detail?.size_spec_id ?? null,
    sizeParentSpecId: detail?.size_spec_id != null && detail?.size_parent_spec_id != null
      ? detail.size_parent_spec_id
      : null,
    isSizeChangeCasually: detail?.is_size_change_casually ?? 0,
    isSizeSpecSyncDetail: detail?.is_size_spec_sync_detail ?? 0,
    isDraft: detail?.is_draft ?? false,
    isPreSale: detail?.is_pre_sale ?? 0,
    isCustoms: detail?.is_customs ?? 0,
    countryId: String(detail?.country_id ?? '0'),
    originCountryId: detail?.origin_country_id ?? 0,
    processingCharges,
    processingChargesInYuan: formatFenAsYuanString(processingCharges),
    processingChargesType: detail?.processing_charges_type ?? 0,
  });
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

function verifyUpdatedDraft({ detail, template, afterDetail, afterTemplate, nextTitle, nextCostTemplateId }) {
  const { regular, spec } = template.savedProperties;
  const expectedSkus = draftSkus(detail);
  const afterSkus = draftSkus(afterDetail);
  const issues = [];
  if (String(afterDetail?.goods_name ?? '') !== nextTitle) issues.push('title_mismatch');
  if (String(afterDetail?.cost_template_id ?? '') !== nextCostTemplateId) issues.push('cost_template_mismatch');
  if (afterSkus.length < expectedSkus.length) issues.push('sku_count_dropped');
  else if (!sameSkus(expectedSkus, afterSkus)) issues.push('sku_content_mismatch');
  issues.push(...galleryIssues(draftGallery(afterDetail), draftGallery(detail)));
  if (!afterTemplate?.savedProperties?.ok) {
    issues.push('template_readback_invalid');
  } else {
    const afterRegular = Array.isArray(afterTemplate.savedProperties.regular) ? afterTemplate.savedProperties.regular : [];
    const afterSpec = Array.isArray(afterTemplate.savedProperties.spec) ? afterTemplate.savedProperties.spec : [];
    if (afterRegular.length < regular.length) issues.push('regular_properties_dropped');
    else if (!sameRegularProperties(regular, afterRegular)) issues.push('regular_properties_mismatch');
    if (afterSpec.length < spec.length) issues.push('spec_properties_dropped');
    else if (missingSpecKeys(collectSavedSpecKeys(spec), collectSavedSpecKeys(afterSpec)).length > 0) {
      issues.push('spec_properties_missing');
    } else if (!matchesSpecs(spec, afterSpec)) issues.push('spec_properties_mismatch');
  }
  if (issues.length > 0) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: `草稿更新后回查不一致: ${issues.join('; ')}`,
      hint: '请用 pdd goods draft get 检查草稿状态后重试',
      detail: { issue: 'draft_update_verification_failed', issues },
      exitCode: ExitCodes.BUSINESS,
    });
  }
  return afterSkus.length;
}

async function updateDraft(ctx, {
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

  const detail = await readDraftDetail(ctx, target);

  if (hasCostTemplate) {
    await assertCostTemplateExists(ctx, costTemplateId);
  }

  const catId = detail?.cat_id;
  if (!catId) throw roundtripError('draft_category_missing', '草稿缺少类目 ID，无法读取属性模板');
  const template = await runEndpoint(ctx.page, GOODS_PUBLISH_TEMPLATE, {
    cat_id: catId,
    goods_commit_id: target.goodsCommitId,
    goods_id: target.goodsId,
  }, endpointCtx);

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
    };
  }

  const throttle = createDraftWriteThrottle(ctx);
  await throttle.run('draft.update', () => runEndpoint(ctx.page, GOODS_PUBLISH_EDIT_DRAFT, {
    goods_commit_id: target.goodsCommitId,
    goods_id: target.goodsId,
    payload,
  }, endpointCtx), ctx.signal);

  const afterDetail = await readDraftDetail(ctx, target);
  const afterTemplate = await runEndpoint(ctx.page, GOODS_PUBLISH_TEMPLATE, {
    cat_id: catId,
    goods_commit_id: target.goodsCommitId,
    goods_id: target.goodsId,
  }, endpointCtx);
  const skuCount = verifyUpdatedDraft({
    detail, template, afterDetail, afterTemplate, nextTitle, nextCostTemplateId,
  });

  return {
    data: toDraftUpdateView({
      goodsId: target.goodsId,
      goodsCommitId: target.goodsCommitId,
      goodsName: nextTitle,
      titleWidth: nextTitleWidth,
      costTemplateId: nextCostTemplateId,
      changedFields,
      dryRun: false,
      verified: { ok: true, skuCount },
      mallId: mallIdOf(ctx),
    }),
  };
}
