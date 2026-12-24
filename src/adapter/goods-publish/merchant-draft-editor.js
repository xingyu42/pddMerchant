import { throwIfAborted } from '../../infra/abort.js';
import { PddCliError, ExitCodes } from '../../infra/errors.js';
import { getLogger } from '../../infra/logger.js';
import { appendUniqueWarnings } from '../../infra/output.js';
import {
  GOODS_PUBLISH_CATEGORY_DETAIL,
  GOODS_PUBLISH_CATEGORY_IS_OPEN,
  GOODS_PUBLISH_COMMIT_DETAIL,
  GOODS_PUBLISH_CREATE_DRAFT,
  GOODS_PUBLISH_EDIT_DRAFT,
  GOODS_PUBLISH_QUERY_DECORATION,
  GOODS_PUBLISH_QUERY_SPEC_BY_NAME,
  GOODS_PUBLISH_QUERY_SPEC_NAME_LIST,
  GOODS_PUBLISH_SAVE_DECORATION,
  GOODS_PUBLISH_SIZE_SPEC_CLASS,
  GOODS_PUBLISH_SIZE_SPEC_META,
  GOODS_PUBLISH_SIZE_SPEC_POST,
  GOODS_PUBLISH_SUBMIT,
  GOODS_PUBLISH_TEMPLATE,
  GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY,
  GOODS_PUBLISH_UPLOAD_SIGNATURE,
} from '../endpoints/goods-publish.js';
import { runEndpoint } from '../run-endpoint.js';
import { readApiDynamicPropertyTemplate } from './api-dynamic-properties.js';
import {
  uploadCarouselViaApi,
  uploadDetailViaApi,
  uploadSkuPreviewsViaApi,
} from './api-media-uploader.js';
import {
  buildApiEditPayload,
  buildDecorationFloorList,
  resolveApiSpecIds,
} from './api-payload-builder.js';
import { SPEC_DIMENSION_ROLES } from './draft-contract.js';
import { createWriteThrottle } from './write-throttle.js';
import { validateExpectedProperties } from './property-handlers.js';
import { assertNoLoginRedirect } from './risk-detector.js';
import {
  buildMediaComparisonKey,
  expectedSpecProperties,
  isFatalReadError,
  matchesSpecs,
  sameEntries,
} from './draft-integrity.js';

function parsePositiveCatId(catId) {
  const numeric = Number(catId);
  if (Number.isSafeInteger(numeric) && numeric > 0) return numeric;
  throw new PddCliError({
    code: 'E_BUSINESS',
    message: '类目 ID 无效，无法创建商家草稿',
    hint: '请检查源商品类目 ID 是否有效',
    detail: { issue: 'cat_id_missing' },
    exitCode: ExitCodes.BUSINESS,
  });
}

function requireCategoryHierarchy(categoryDetail, catId) {
  const { catIds = [], cats = [] } = categoryDetail ?? {};
  const leafIndex = catIds.indexOf(catId);
  const valid = leafIndex >= 0 && catIds.length === cats.length && catIds.every((id, index) => {
    if (index > leafIndex) return id === 0 && cats[index] == null;
    return Number.isSafeInteger(id) && id > 0 && Boolean(cats[index]?.trim());
  });
  if (!valid) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: '类目层级信息缺失或无效',
      hint: '未能从商家后台获取有效类目路径，已在创建草稿前停止',
      detail: { issue: 'category_hierarchy_missing', cat_id: catId },
      exitCode: ExitCodes.BUSINESS,
    });
  }
}

function readDraftTemplate(page, draft, endpointCtx) {
  return runEndpoint(page, GOODS_PUBLISH_TEMPLATE, {
    cat_id: draft.catId,
    goods_commit_id: draft.goodsCommitId,
    goods_id: draft.goodsId,
  }, endpointCtx);
}

async function openApiMerchantDraft({
  catId,
  page,
  client,
  signal,
  deadlineAt,
  clock,
  effectiveLog,
  throttle,
}) {
  throwIfAborted(signal);
  const numericCatId = parsePositiveCatId(catId);
  const endpointCtx = { client, signal, deadlineAt, clock, log: effectiveLog };

  effectiveLog.info({ catId: numericCatId }, 'goods-publish: Phase C — API category detail + open check');
  const categoryDetail = await runEndpoint(
    page,
    GOODS_PUBLISH_CATEGORY_DETAIL,
    { cat_id: numericCatId },
    endpointCtx,
  );
  if (categoryDetail?.invalidQualification !== false) {
    const qualificationMissing = categoryDetail?.invalidQualification !== true;
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: qualificationMissing ? '类目资质校验结果缺失' : '当前店铺无该类目发布资质',
      hint: qualificationMissing
        ? '未能确认当前店铺对该类目的发布资质，已在创建草稿前停止'
        : '类目资质校验未通过，已在创建草稿前停止',
      detail: {
        issue: 'category_qualification_invalid',
        cat_id: numericCatId,
        ...(qualificationMissing ? { reason: 'qualification_missing' } : {}),
      },
      exitCode: ExitCodes.BUSINESS,
    });
  }
  requireCategoryHierarchy(categoryDetail, numericCatId);

  const openCheck = await runEndpoint(
    page,
    GOODS_PUBLISH_CATEGORY_IS_OPEN,
    { cat_id: numericCatId },
    endpointCtx,
  );
  if (openCheck?.open !== true) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: '当前店铺未开放该商品类目',
      hint: '类目未对当前店铺开放，已在创建草稿前停止',
      detail: { issue: 'category_not_open_to_mall', cat_id: numericCatId },
      exitCode: ExitCodes.BUSINESS,
    });
  }

  const draft = await throttle.run('publish.create_draft', async () => {
    effectiveLog.info({ catId: numericCatId }, 'goods-publish: creating merchant draft via API');
    const created = await runEndpoint(
      page,
      GOODS_PUBLISH_CREATE_DRAFT,
      {
        cat_id: numericCatId,
        cat_ids: categoryDetail.catIds,
        cats: categoryDetail.cats,
      },
      endpointCtx,
    );
    return {
      goodsCommitId: created.goods_commit_id,
      goodsId: String(created.goods_id),
      catId: numericCatId,
      catIds: categoryDetail.catIds,
      cats: categoryDetail.cats,
      categoryPath: categoryDetail.categoryPath,
    };
  }, signal);

  effectiveLog.info({ catId: numericCatId }, 'goods-publish: loading merchant property template via API');
  const initialTemplate = await readDraftTemplate(page, draft, endpointCtx);
  return { draft, initialTemplate };
}

async function verifySavedDecoration({
  draft,
  uploadedDetail,
  page,
  endpointCtx,
  signal,
  effectiveLog,
}) {
  const expectedCount = uploadedDetail.length;
  let queryResult;
  try {
    queryResult = await runEndpoint(
      page,
      GOODS_PUBLISH_QUERY_DECORATION,
      { goods_commit_id: draft.goodsCommitId, goods_id: draft.goodsId },
      endpointCtx,
    );
  } catch (err) {
    if (isFatalReadError(err, signal)) throw err;
    effectiveLog.warn(
      { goodsCommitId: draft.goodsCommitId, expected_count: expectedCount },
      'goods-publish: detail decoration verification unavailable',
    );
    return { ok: true, skipped: true, warnings: ['detail_decoration_verification_unavailable'] };
  }

  const floorList = Array.isArray(queryResult?.floorList) ? queryResult.floorList : [];
  const urls = floorList.map(floor => floor?.type === 'image' && Array.isArray(floor.content_list)
    && floor.content_list.length === 1 ? floor.content_list[0]?.img_url : null);
  const actualKeys = urls.map(buildMediaComparisonKey);
  const actualCount = actualKeys.filter(Boolean).length;
  const expectedKeys = uploadedDetail.map(item => buildMediaComparisonKey(item.url));
  if (!sameEntries(expectedKeys, actualKeys, (value) => value)) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: '详情图保存后回查的装修楼层与上传图片不一致',
      hint: '详情图楼层未被平台持久化，已阻止继续发布',
      detail: {
        issue: 'detail_decoration_verification_failed',
        expected_count: expectedCount,
        actual_count: actualCount,
      },
      exitCode: ExitCodes.BUSINESS,
    });
  }
  effectiveLog.info(
    { goodsCommitId: draft.goodsCommitId, expected_count: expectedCount, actual_count: actualCount },
    'goods-publish: detail decoration verified OK',
  );
  return { ok: true, skipped: false, warnings: [] };
}

async function verifySavedApiDraft({
  draft,
  plan,
  expectedGallery,
  page,
  endpointCtx,
  signal,
  verify,
  effectiveLog,
}) {
  let detailResp;
  try {
    detailResp = await runEndpoint(
      page,
      GOODS_PUBLISH_COMMIT_DETAIL,
      { goods_commit_id: draft.goodsCommitId, goods_id: draft.goodsId },
      endpointCtx,
    );
  } catch (err) {
    if (isFatalReadError(err, signal)) throw err;
    const verification = verify(err);
    effectiveLog.warn({ goodsCommitId: draft.goodsCommitId, ...verification?.observation }, 'goods-publish: API draft verification unavailable');
    return verification;
  }

  const verification = verify(detailResp?.raw ?? detailResp?.detail ?? detailResp, {
    goodsCommitId: draft.goodsCommitId,
    goodsId: draft.goodsId,
    expectedCostTemplateId: plan.costTemplateId,
    expectedFullCountDiscountRate: plan.fullCountDiscountRate,
    expectedSkuPricing: plan.pricingPlan?.skuPricing,
    expectedGallery,
  });
  if (verification?.skipped) {
    effectiveLog.warn({ goodsCommitId: draft.goodsCommitId, ...verification.observation }, 'goods-publish: API draft verification unavailable');
  } else {
    effectiveLog.info({ goodsCommitId: draft.goodsCommitId }, 'goods-publish: API draft verified OK');
  }
  return verification;
}

async function createDisabledSizeSpec({
  catId,
  specResolution,
  page,
  endpointCtx,
  throttle,
  signal,
  effectiveLog,
}) {
  const sizeDim = (specResolution?.dimensions ?? []).find((dim) => dim.role === SPEC_DIMENSION_ROLES.SIZE);
  if (!sizeDim || sizeDim.valueMap.size === 0) return null;

  const classRes = await runEndpoint(page, GOODS_PUBLISH_SIZE_SPEC_CLASS, { cat_id: catId }, endpointCtx);
  const classId = classRes?.leafClassId;
  if (!classId) return null;

  const metaRes = await runEndpoint(page, GOODS_PUBLISH_SIZE_SPEC_META, { class_id: classId }, endpointCtx);
  const groups = metaRes?.groups ?? [];
  if (groups.length === 0) return null;

  const entries = [...sizeDim.valueMap.values()];
  const preferredGroupName = entries.find((entry) => entry.groupName)?.groupName ?? '';
  const group = groups.find((item) => item?.name === preferredGroupName) ?? groups[0];
  const groupId = Number(group?.id);
  if (!Number.isSafeInteger(groupId) || groupId <= 0) return null;

  const posted = await throttle.run('publish.size_spec_post', async () => runEndpoint(
    page,
    GOODS_PUBLISH_SIZE_SPEC_POST,
    {
      payload: {
        content: {
          meta: { groups: [{ id: groupId }], elements: [] },
          records: entries.map((entry) => ({ values: { [String(groupId)]: entry.value } })),
          pic_url: '',
        },
        status: 1,
        class_id: classId,
      },
    },
    endpointCtx,
  ), signal);
  if (!posted?.sizeSpecId) return null;

  effectiveLog.info(
    { catId, classId, groupId, sizeSpecId: posted.sizeSpecId },
    'goods-publish: disabled size chart created via API',
  );
  return {
    sizeSpecId: posted.sizeSpecId,
    sizeParentSpecId: sizeDim.parentSpecId,
  };
}

async function uploadDraftMedia({
  plan,
  page,
  endpointCtx,
  signal,
  effectiveLog,
  warnings,
  uploadCarousel,
  uploadDetail,
  uploadSkuPreviews,
}) {
  const getSignature = ({ bucketTag }) => runEndpoint(
    page,
    GOODS_PUBLISH_UPLOAD_SIGNATURE,
    { bucket_tag: bucketTag },
    endpointCtx,
  );
  const mediaOpts = {
    getSignature,
    imageTransform: Boolean(plan.imageTransform),
    signal,
    log: effectiveLog,
  };

  const carouselResult = await uploadCarousel(plan.source.carousel, mediaOpts);
  appendUniqueWarnings(warnings, carouselResult.warnings);

  const hasSkuPreviews = Array.isArray(plan.skuPreviewPlan) && plan.skuPreviewPlan.length > 0;
  const uploadedSkuPreviewPlan = hasSkuPreviews
    ? await uploadSkuPreviews(plan.skuPreviewPlan, mediaOpts)
    : [];

  const hasDetailImgs = Array.isArray(plan.source.detailImgs) && plan.source.detailImgs.length > 0;
  let uploadedDetail = [];
  if (hasDetailImgs) {
    const detailResult = await uploadDetail(plan.source.detailImgs, mediaOpts);
    appendUniqueWarnings(warnings, detailResult.warnings);
    uploadedDetail = detailResult.uploaded;
    if (!Array.isArray(uploadedDetail) || !uploadedDetail.length
      || uploadedDetail.some(item => !buildMediaComparisonKey(item?.url))) {
      throw new PddCliError({
        code: 'E_BUSINESS', message: '详情图上传结果缺少有效地址',
        detail: { issue: 'detail_upload_invalid' }, exitCode: ExitCodes.BUSINESS,
      });
    }
  }

  return {
    uploadedCarousel: carouselResult.uploaded,
    uploadedDetail,
    uploadedSkuPreviewPlan,
    expectedGallery: [
      ...carouselResult.uploaded.map(item => ({ type: 1, url: item?.url })),
      ...uploadedDetail.map(item => ({ type: 2, url: item.url })),
    ],
  };
}

async function verifySavedTemplateProperties({
  draft,
  catId,
  page,
  endpointCtx,
  convergedPlan,
  expectedSpecs,
}) {
  if (!convergedPlan.plan.length && !expectedSpecs.length) return;
  const { savedProperties } = await readDraftTemplate(page, { ...draft, catId }, endpointCtx);
  const issues = new Set();
  const counts = validateExpectedProperties(savedProperties.regular, convergedPlan.plan, issues);
  if (!savedProperties.ok || !matchesSpecs(expectedSpecs, savedProperties.spec)) {
    issues.add('spec_properties_mismatch');
  }
  if (issues.size) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: '草稿保存后回查的商品属性与发布计划不一致',
      hint: '请检查草稿中的规格、预览图、商品属性和材质比例，已停止提交',
      detail: { issue: 'saved_goods_property_mismatch', issues: [...issues], ...counts },
      exitCode: ExitCodes.BUSINESS,
    });
  }
}

async function populateAndSaveApiMerchantDraft({
  draft,
  plan,
  initialTemplate,
  initialPropertyPlan,
  page,
  client,
  signal,
  deadlineAt,
  clock,
  warnings,
  effectiveLog,
  throttle,
  convergeDynamic,
  preparePayload,
  verifyDetail,
  readApiDynamicTemplate,
  uploadCarousel,
  uploadDetail,
  uploadSkuPreviews,
}) {
  throwIfAborted(signal);
  const catId = parsePositiveCatId(draft?.catId ?? plan?.source?.catID3 ?? plan?.source?.catID);
  const endpointCtx = { client, signal, deadlineAt, clock, log: effectiveLog };

  appendUniqueWarnings(warnings, plan.pricingValidation?.warnings);
  let latestPlanEntries = [...(initialPropertyPlan?.plan ?? [])];
  const { template: convergedTemplate, propertyPlan: convergedPlan } = await convergeDynamic({
    sourceProperties: plan.source.goodsProperties,
    initialTemplate,
    initialPlan: initialPropertyPlan,
    readDynamicTemplate: (currentTemplate) => readApiDynamicTemplate({
      catId,
      currentTemplate,
      currentPlan: latestPlanEntries,
      fetchTemplateWithProperty: (payload) => runEndpoint(
        page,
        GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY,
        payload,
        endpointCtx,
      ),
    }),
    fillDependentProperties: async (addedPlan) => {
      latestPlanEntries = [...latestPlanEntries, ...(Array.isArray(addedPlan) ? addedPlan : [])];
    },
  });
  appendUniqueWarnings(warnings, convergedPlan.warnings);

  const specResolution = await resolveApiSpecIds({
    catId,
    skuDimensions: plan.source.skuDimensions,
    skus: plan.source.skus,
    specModule: convergedTemplate?.specModule ?? initialTemplate?.specModule ?? null,
    querySpecByName: (params) => runEndpoint(page, GOODS_PUBLISH_QUERY_SPEC_BY_NAME, params, endpointCtx),
    querySpecNameList: (params) => runEndpoint(page, GOODS_PUBLISH_QUERY_SPEC_NAME_LIST, params, endpointCtx),
  });

  const hasSkuPreviews = Array.isArray(plan.skuPreviewPlan) && plan.skuPreviewPlan.length > 0;
  const {
    uploadedCarousel,
    uploadedDetail,
    uploadedSkuPreviewPlan,
    expectedGallery,
  } = await uploadDraftMedia({
    plan, page, endpointCtx, signal, effectiveLog, warnings,
    uploadCarousel, uploadDetail, uploadSkuPreviews,
  });
  const expectedSpecs = expectedSpecProperties(specResolution.dimensions, uploadedSkuPreviewPlan);

  const sizeSpec = await createDisabledSizeSpec({
    catId,
    specResolution,
    page,
    endpointCtx,
    throttle,
    signal,
    effectiveLog,
  });

  const rawEditPayload = buildApiEditPayload({
    draft: { ...draft, catId },
    source: plan.source,
    pricingPlan: plan.pricingPlan,
    fullCountDiscountRate: plan.fullCountDiscountRate,
    costTemplateId: plan.costTemplateId,
    propertyPlan: convergedPlan.plan,
    template: convergedTemplate,
    specResolution,
    uploadedCarousel,
    uploadedDetail,
    uploadedSkuPreviewPlan,
    sizeSpec,
  });
  const prepared = preparePayload(rawEditPayload, {
    costTemplateId: plan.costTemplateId,
    expectedSkuPricing: plan.pricingPlan?.skuPricing,
    expectedPropertyPlan: convergedPlan.plan,
    expectedSpecs,
    expectedGallery,
    expectedSkuPreviewPlan: hasSkuPreviews ? uploadedSkuPreviewPlan : undefined,
    expectedFullCountDiscountRate: plan.fullCountDiscountRate,
  });

  await throttle.run('publish.save_draft', async () => {
    effectiveLog.info({ costTemplateId: plan.costTemplateId }, 'goods-publish: Phase E — saving draft via API');
    return runEndpoint(
      page,
      GOODS_PUBLISH_EDIT_DRAFT,
      {
        goods_commit_id: draft.goodsCommitId,
        goods_id: draft.goodsId,
        payload: prepared.body,
      },
      endpointCtx,
    );
  }, signal);

  await verifySavedTemplateProperties({
    draft, catId, page, endpointCtx, convergedPlan, expectedSpecs,
  });

  if (uploadedDetail.length > 0) {
    const decorationFloorList = buildDecorationFloorList(uploadedDetail);
    await throttle.run('publish.save_decoration', async () => {
      effectiveLog.info({ detail_count: uploadedDetail.length }, 'goods-publish: saving detail decoration via API');
      return runEndpoint(
        page,
        GOODS_PUBLISH_SAVE_DECORATION,
        {
          goods_id: draft.goodsId,
          goods_commit_id: draft.goodsCommitId,
          decoration_floor_list: decorationFloorList,
        },
        endpointCtx,
      );
    }, signal);
    const decoVerification = await verifySavedDecoration({
      draft,
      uploadedDetail,
      page,
      endpointCtx,
      signal,
      effectiveLog,
    });
    appendUniqueWarnings(warnings, decoVerification.warnings);
  }

  const verification = await verifySavedApiDraft({
    draft,
    plan,
    expectedGallery,
    page,
    endpointCtx,
    signal,
    verify: verifyDetail,
    effectiveLog,
  });
  appendUniqueWarnings(warnings, verification?.warnings);

  return {
    propertyMapping: convergedPlan,
    uploadedSkuPreviewPlan,
    saved: {
      success: true,
      payload_validation: prepared.validation?.summary ?? null,
      verification,
    },
    warnings,
  };
}

export async function submitMerchantDraft(draft, {
  page,
  client,
  signal,
  deadlineAt,
  clock,
  effectiveLog = getLogger(),
  throttle,
  checkRisk = assertNoLoginRedirect,
  skipBeforeCheck = false,
}) {
  throwIfAborted(signal);
  if (!skipBeforeCheck) await checkRisk(page, { phase: 'submit:before' });

  const submitResult = await throttle.run('publish.submit', async () => {
    effectiveLog.info('goods-publish: Phase F — submitting goods');
    return runEndpoint(page, GOODS_PUBLISH_SUBMIT, {
      goods_commit_id: draft.goodsCommitId,
      goods_id: draft.goodsId,
    }, {
      client,
      signal,
      deadlineAt,
      clock,
      log: effectiveLog,
    });
  }, signal);

  try {
    await checkRisk(page, { phase: 'submit:after' });
  } catch (err) {
    if (err instanceof PddCliError) {
      const existingDetail = err.detail && typeof err.detail === 'object' && !Array.isArray(err.detail)
        ? err.detail
        : {};
      const sentHint = '提交请求已发出，请勿盲目重复提交，请先核查草稿/商品状态';
      throw new PddCliError({
        code: err.code,
        message: err.message,
        hint: err.hint ? `${err.hint}（${sentHint}）` : sentHint,
        detail: { ...existingDetail, phase: existingDetail.phase ?? 'submit:after', submit_request_sent: true },
        exitCode: err.exitCode,
      });
    }
    throw err;
  }
  return { success: submitResult?.success === true };
}

export function createLiveMerchantDraftEditor(options = {}) {
  const {
    endpoint = null,
    page: boundPage = null,
    clock,
    log = getLogger(),
    checkRisk = assertNoLoginRedirect,
    convergeDynamic = null,
    preparePayload = null,
    verifyDetail = null,
    readApiDynamicTemplate = readApiDynamicPropertyTemplate,
    uploadCarousel = uploadCarouselViaApi,
    uploadDetail = uploadDetailViaApi,
    uploadSkuPreviews = uploadSkuPreviewsViaApi,
  } = options;
  const throttle = options.writeThrottle ?? createWriteThrottle({
    tokensPerMinute: options.writeRateTokensPerMinute ?? 20,
    enabled: options.throttleEnabled,
    mode: options.mode ?? 'live',
    now: clock?.now,
    sleep: clock?.sleep,
  });

  return Object.freeze({
    openDraft({ catId, page = boundPage, client = endpoint, signal, deadlineAt, clock: callClock, log: callLog } = {}) {
      return openApiMerchantDraft({
        catId, page, client, signal, deadlineAt,
        clock: callClock ?? clock, effectiveLog: callLog ?? log, throttle,
      });
    },
    populateAndSaveDraft({
      draft,
      plan,
      initialTemplate,
      initialPropertyPlan,
      page = boundPage,
      client = endpoint,
      signal,
      deadlineAt,
      clock: callClock,
      warnings = [],
      log: callLog,
    } = {}) {
      return populateAndSaveApiMerchantDraft({
        draft, plan, initialTemplate, initialPropertyPlan, page, client, signal, deadlineAt,
        clock: callClock ?? clock, warnings, effectiveLog: callLog ?? log, throttle,
        convergeDynamic, preparePayload, verifyDetail, readApiDynamicTemplate,
        uploadCarousel, uploadDetail, uploadSkuPreviews,
      });
    },
    submitDraft(draft, { page = boundPage, client = endpoint, signal, deadlineAt, clock: callClock, log: callLog } = {}) {
      return submitMerchantDraft(draft, {
        page, client, signal, deadlineAt,
        clock: callClock ?? clock, effectiveLog: callLog ?? log, throttle, checkRisk,
      });
    },
  });
}
