import { PddCliError, ExitCodes } from '../infra/errors.js';
import { redactRecursive } from '../infra/logger.js';
import { appendUniqueWarnings } from '../infra/output.js';
import { parseGoodsUrl } from './goods-publish/source-normalizer.js';
import { validateSourceOutPath, writeStructuredSourceExport } from './goods-publish/source-file-writer.js';
import {
  planPreDraftPublish,
  buildInitialPropertyPlan,
  propertyMappingError,
} from './goods-publish/draft-planner.js';
import { runEndpoint } from '../adapter/run-endpoint.js';
import {
  GOODS_PUBLISH_COST_TEMPLATE_LIST,
} from '../adapter/endpoints/goods-publish.js';
import { toCostTemplateView } from './views/goods.js';
import { toPublishView, toSourceFetchView } from './views/goods-publish.js';
import { mallIdOf } from './views/_shared.js';

const STRIPPED_DETAIL_KEYS = new Set([
  'proxy',
  'server',
  'authKey',
  'auth_key',
  'imageUrl',
  'image_url',
  'sourceImageUrl',
  'source_image_url',
  'uploadedImageUrl',
  'uploaded_image_url',
  'thumbUrl',
  'thumb_url',
  'carousel',
  'detailImgs',
  'detail_imgs',
  'react',
  'rawReact',
  'reactFiber',
  'rawTemplate',
  'raw_template',
]);

const URL_PATH_KEYS = new Set(['url', 'pageUrl', 'page_url']);

function stripUrlQuery(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl;
  try {
    return new URL(rawUrl).pathname;
  } catch {
    return rawUrl.split('?')[0].split('#')[0];
  }
}

function sanitizeDetailValue(value, seen = new WeakSet()) {
  if (value == null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeDetailValue(item, seen));

  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (STRIPPED_DETAIL_KEYS.has(key) || key.startsWith('__react')) continue;
    out[key] = URL_PATH_KEYS.has(key) ? stripUrlQuery(entry) : sanitizeDetailValue(entry, seen);
  }
  return out;
}

function attachPublishErrorDetail(err, { stage, sourceCached }) {
  if (!(err instanceof PddCliError)) return err;
  const existing = err.detail && typeof err.detail === 'object' && !Array.isArray(err.detail)
    ? err.detail
    : {};
  const cleaned = sanitizeDetailValue(existing);
  err.detail = redactRecursive({
    ...cleaned,
    stage: cleaned.stage ?? stage,
    source_cached: typeof cleaned.source_cached === 'boolean' ? cleaned.source_cached : Boolean(sourceCached),
  });
  return err;
}

async function runPublishStage(stage, getSourceCached, fn) {
  try {
    return await fn();
  } catch (err) {
    throw attachPublishErrorDetail(err, { stage, sourceCached: getSourceCached() });
  }
}

async function listCostTemplates(ctx) {
  const result = await runEndpoint(ctx.page, GOODS_PUBLISH_COST_TEMPLATE_LIST, {}, ctx);
  const templates = result.templates ?? [];
  return templates.map((template) => ({
    id: template.id ?? template.cost_template_id ?? template.costTemplateId ?? null,
    name: template.name ?? template.costTemplateName ?? '',
    free_province_need: template.free_province_need ?? null,
  }));
}

export async function getCostTemplatesView(ctx) {
  const items = (await listCostTemplates(ctx)).map(toCostTemplateView);
  const headline = items.length === 0
    ? ['当前店铺没有运费模板']
    : [`共 ${items.length} 个运费模板`];
  return { headline, items, total: items.length, mall_id: mallIdOf(ctx) };
}

async function resolvePublishCostTemplate(ctx, requestedId = null) {
  const templates = (await listCostTemplates(ctx))
    .filter((template) => template.id != null && String(template.id) !== '');
  if (templates.length === 0) {
    throw new PddCliError({
      code: 'E_BUSINESS',
      message: '未找到可用运费模板',
      hint: '请先在商家后台创建至少一个运费模板后重试',
      exitCode: ExitCodes.BUSINESS,
    });
  }

  if (requestedId == null || String(requestedId).trim() === '') return templates[0];
  const selected = templates.find((template) => String(template.id ?? '') === String(requestedId));
  if (selected) return selected;

  throw new PddCliError({
    code: 'E_USAGE',
    message: `运费模板不存在: ${requestedId}`,
    hint: '运行 pdd goods templates 查看可用运费模板 ID',
    detail: { cost_template_id: requestedId },
    exitCode: ExitCodes.USAGE,
  });
}

function resolveSourceFetcher(ctx) {
  const sourceFetcher = ctx?.goodsPublish?.sourceFetcher ?? ctx?.runtime?.ports?.goodsPublish?.sourceFetcher;
  if (sourceFetcher && typeof sourceFetcher.prepare === 'function') {
    return sourceFetcher;
  }
  throw new PddCliError({
    code: 'E_CONFIG_INVALID',
    message: 'fetchSourceGoods: GoodsPublishPort.sourceFetcher is required',
    hint: '请通过命令运行时或 ctx.goodsPublish 注入 GoodsPublishPort.sourceFetcher 实例',
    detail: { source: 'runtime', reason: 'goods_publish_port_missing' },
    exitCode: ExitCodes.GENERAL,
  });
}

function resolveGoodsPublishPort(ctx) {
  const port = ctx.goodsPublish ?? ctx.runtime?.ports?.goodsPublish;
  if (port?.sourceFetcher && port?.categoryResolver && port?.draftEditor) {
    return port;
  }
  throw new PddCliError({
    code: 'E_CONFIG_INVALID',
    message: 'publishGoods: GoodsPublishPort is required',
    hint: '请通过命令运行时或 ctx.goodsPublish 注入 GoodsPublishPort 实例',
    detail: { source: 'runtime', reason: 'goods_publish_port_missing' },
    exitCode: ExitCodes.GENERAL,
  });
}

function categoryTextOf(category) {
  if (typeof category?.searchText === 'string' && category.searchText) return category.searchText;
  const cates = category?.cates || category?.cats || [];
  return Array.isArray(cates) ? cates.filter(Boolean).join(' > ') : '';
}

async function prepareAcquisition(sourceFetcher, sourceSpec, ctx, cwd) {
  if (sourceSpec.kind === 'file') {
    if (typeof sourceFetcher.prepareFromFile !== 'function') {
      throw new PddCliError({
        code: 'E_CONFIG_INVALID',
        message: 'publishGoods: SourceProductFetcher.prepareFromFile is required',
        hint: '请通过支持结构化货源文件的 GoodsPublishPort 运行',
        detail: { source: 'runtime', reason: 'source_file_prepare_missing' },
        exitCode: ExitCodes.GENERAL,
      });
    }
    return sourceFetcher.prepareFromFile(sourceSpec.sourceFile, { cwd, log: ctx.log });
  }
  return sourceFetcher.prepare(sourceSpec.goodsUrl, { log: ctx.log });
}

async function prepareAndFetchSource({
  ctx,
  sourceSpec,
  cwd,
  costTemplateId = null,
  sourceHeaded = false,
  sourceSessionMode: explicitSessionMode,
  sourceFetcher,
  warnings,
  getSourceCached,
  setSourceCached,
}) {
  const acquisition = await runPublishStage('prepare_source', getSourceCached, async () => {
    const prepared = await prepareAcquisition(sourceFetcher, sourceSpec, ctx, cwd);
    setSourceCached(Boolean(prepared?.cacheHit));
    return prepared;
  });

  const selectedTemplate = await runPublishStage('cost_template', getSourceCached, () =>
    resolvePublishCostTemplate(ctx, costTemplateId),
  );

  const resolvedSourceSessionMode = sourceSpec.kind === 'file'
    ? undefined
    : (sourceHeaded
      ? 'isolated-headed'
      : (explicitSessionMode ?? (ctx.runtime?.env?.sourceBrowserMode === 'headed' ? 'isolated-headed' : undefined)));

  const source = await runPublishStage('scrape_source', getSourceCached, async () => {
    const fetchOpts = sourceSpec.kind === 'file'
      ? { signal: ctx.signal, log: ctx.log }
      : {
          signal: ctx.signal,
          consumerAccount: ctx.config?.consumerAccount,
          warnings,
          browserSession: ctx.browserSession,
          ...(resolvedSourceSessionMode ? { sourceSessionMode: resolvedSourceSessionMode } : {}),
          log: ctx.log,
        };
    const fetched = await acquisition.fetch(fetchOpts);
    appendUniqueWarnings(warnings, acquisition.warnings);
    return fetched;
  });

  return { acquisition, selectedTemplate, source };
}

async function createAndPopulateDraft({
  ctx,
  draftEditor,
  categorySearchText,
  preDraftPlan,
  selectedTemplate,
  warnings,
  getSourceCached,
}) {
  const { source } = preDraftPlan;
  const { draft, initialTemplate } = await runPublishStage('open_draft', getSourceCached, () =>
    draftEditor.openDraft({
      categorySearchText,
      catId: source.catID3 || source.catID,
      page: ctx.page,
      client: ctx.client,
      signal: ctx.signal,
      deadlineAt: ctx.deadlineAt,
      clock: ctx.runtime?.clock ?? ctx.clock,
      log: ctx.log,
    }),
  );

  const initialPropertyPlan = await runPublishStage('plan_initial_properties', getSourceCached, () => {
    const mapping = buildInitialPropertyPlan(source.goodsProperties, initialTemplate);
    if (!mapping.ok) throw propertyMappingError(mapping);
    return mapping;
  });

  const savedDraft = await runPublishStage('populate_and_save_draft', getSourceCached, () =>
    draftEditor.populateAndSaveDraft({
      draft,
      plan: {
        source,
        costTemplateId: selectedTemplate.id,
        pricingPlan: preDraftPlan.pricingPlan,
        pricingValidation: preDraftPlan.pricingValidation,
        skuPreviewPlan: preDraftPlan.skuPreviewPlan,
        fullCountDiscountRate: ctx.runtimeConfig?.fullCountDiscountRate,
      },
      initialTemplate,
      initialPropertyPlan,
      page: ctx.page,
      signal: ctx.signal,
      warnings,
      log: ctx.log,
    }),
  );

  appendUniqueWarnings(warnings, savedDraft.warnings);
  return {
    draft,
    propertyMapping: savedDraft.propertyMapping ?? initialPropertyPlan,
    uploadedSkuPreviewPlan: savedDraft.uploadedSkuPreviewPlan ?? [],
  };
}

async function runPublishWithSpec(ctx, sourceSpec, opts = {}) {
  const { warnings = [], source_goods_id: resolvedSourceGoodsId, ...result } = await runPublishFlow(ctx, sourceSpec, opts);
  const sourceGoodsId = sourceSpec.sourceGoodsId ?? resolvedSourceGoodsId ?? null;
  return { data: toPublishView(result, { sourceGoodsId, mallId: mallIdOf(ctx) }), warnings };
}

// 对外入口：内部流程（live / mock）结果统一投影为 v2 视图；warnings 单独返回供 runner 汇入 meta.warnings
export async function publishGoodsFromLink(ctx, goodsUrl, opts = {}) {
  const sourceGoodsId = await runPublishStage('parse_url', () => false, () => parseGoodsUrl(goodsUrl));
  return runPublishWithSpec(ctx, { kind: 'url', goodsUrl, sourceGoodsId }, opts);
}

async function scrapeStandaloneSource({
  ctx,
  sourceFetcher,
  goodsUrl,
  headed,
  consumerAccount,
  warnings,
  getSourceCached,
  setSourceCached,
}) {
  const acquisition = await runPublishStage('prepare_source', getSourceCached, async () => {
    const prepared = await sourceFetcher.prepare(goodsUrl, { log: ctx?.log });
    setSourceCached(Boolean(prepared?.cacheHit));
    return prepared;
  });

  const sourceSessionMode = headed ? 'isolated-headed' : 'isolated-headless';
  const source = await runPublishStage('scrape_source', getSourceCached, async () => {
    const fetched = await acquisition.fetch({
      signal: ctx?.signal,
      consumerAccount,
      warnings,
      sourceSessionMode,
      log: ctx?.log,
    });
    appendUniqueWarnings(warnings, acquisition.warnings);
    return fetched;
  });

  return { acquisition, source };
}

/** Fetch a consumer-side source product standalone without merchant session or freight templates. */
export async function fetchSourceGoods(ctx, goodsUrl, opts = {}) {
  const outFile = opts.outFile !== undefined ? opts.outFile : ctx?.config?.out;
  const outTarget = validateSourceOutPath(outFile, { cwd: opts.cwd ?? process.cwd() });
  const sourceFetcher = resolveSourceFetcher(ctx);
  const warnings = [];
  let sourceCached = false;
  const getSourceCached = () => sourceCached;

  const goodsId = await runPublishStage('parse_url', getSourceCached, () => parseGoodsUrl(goodsUrl));
  const { acquisition, source } = await scrapeStandaloneSource({
    ctx,
    sourceFetcher,
    goodsUrl,
    headed: opts.headed ?? Boolean(ctx?.config?.headed),
    consumerAccount: opts.consumerAccount ?? ctx?.config?.consumerAccount,
    warnings,
    getSourceCached,
    setSourceCached: (value) => { sourceCached = value; },
  });

  const exportedFile = outTarget
    ? await runPublishStage('export_source', getSourceCached, () =>
        writeStructuredSourceExport(outTarget, acquisition.goodsId ?? goodsId, source, {
          clock: ctx?.runtime?.clock ?? ctx?.clock,
        }),
      )
    : null;

  const cacheHit = Boolean(acquisition.cacheHit);
  const cached = typeof acquisition.cached === 'boolean' ? acquisition.cached : cacheHit;

  return {
    data: toSourceFetchView(source, {
      goodsId: acquisition.goodsId ?? goodsId,
      cacheHit,
      cached,
      exportedFile,
    }),
    warnings,
  };
}

function resolvePublishSourceInput(sourceInput, sourceHeaded) {
  const { url, sourceFile } = sourceInput ?? {};
  const hasUrl = url != null;
  const hasSourceFile = sourceFile != null;

  if (hasUrl && hasSourceFile) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: '--url 与 --source-file 不能同时使用',
      hint: '请二选一：pdd goods publish --url <商品链接> 或 pdd goods publish --source-file <文件.json>',
      exitCode: ExitCodes.USAGE,
    });
  }
  if (sourceHeaded && hasSourceFile) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: '--source-file 与 --source-headed 不能同时使用',
      hint: '本地结构化货源文件模式不启动消费端浏览器，请移除 --source-headed 或改用 --url',
      exitCode: ExitCodes.USAGE,
    });
  }
  if (!hasUrl && !hasSourceFile) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: '必须提供 --url 或 --source-file 参数之一',
      hint: '用法: pdd goods publish --url <商品链接> 或 pdd goods publish --source-file <文件.json>',
      exitCode: ExitCodes.USAGE,
    });
  }
  return hasSourceFile ? { kind: 'file', sourceFile } : { kind: 'url', url };
}

/** Publish a product from mutually exclusive `--url` or `--source-file` input. */
export async function publishGoods(ctx, sourceInput = {}, opts = {}) {
  const target = resolvePublishSourceInput(sourceInput, Boolean(opts?.sourceHeaded));
  if (target.kind === 'file') {
    return runPublishWithSpec(ctx, target, opts);
  }
  return publishGoodsFromLink(ctx, target.url, opts);
}

async function runPublishFlow(ctx, sourceSpec, opts = {}) {
  const draftOnly = opts.draftOnly ?? true;
  const warnings = [];
  let sourceCached = false;
  const getSourceCached = () => sourceCached;
  const { sourceFetcher, categoryResolver, draftEditor } = resolveGoodsPublishPort(ctx);

  const { acquisition, selectedTemplate, source: fetchedSource } = await prepareAndFetchSource({
    ctx,
    sourceSpec,
    cwd: opts.cwd,
    costTemplateId: opts.costTemplateId ?? null,
    sourceHeaded: Boolean(opts.sourceHeaded),
    sourceSessionMode: opts.sourceSessionMode,
    sourceFetcher,
    warnings,
    getSourceCached,
    setSourceCached: (value) => { sourceCached = value; },
  });

  const preDraftPlan = await runPublishStage('plan_pre_draft', getSourceCached, () =>
    planPreDraftPublish(fetchedSource, {
      fullCountDiscountRate: ctx.runtimeConfig?.fullCountDiscountRate,
    }),
  );

  const category = await runPublishStage('resolve_category', getSourceCached, () => {
    const catId3 = preDraftPlan.source.catID3 || preDraftPlan.source.catID;
    ctx.log?.info?.({ catId3 }, 'goods-publish: Phase B — resolving category');
    return categoryResolver.resolve(
      { catId1: preDraftPlan.source.catID1, catId2: preDraftPlan.source.catID2, catId3 },
      { signal: ctx.signal, apiBase: ctx.runtimeConfig?.categoryApiBase, log: ctx.log },
    );
  });
  const categorySearchText = categoryTextOf(category);
  ctx.log?.info?.({ categorySearchText }, 'goods-publish: category search text');

  const { draft, propertyMapping, uploadedSkuPreviewPlan } = await createAndPopulateDraft({
    ctx,
    draftEditor,
    categorySearchText,
    preDraftPlan,
    selectedTemplate,
    warnings,
    getSourceCached,
  });

  const submit = draftOnly
    ? null
    : await runPublishStage('submit_draft', getSourceCached, async () => {
        const result = await draftEditor.submitDraft(draft, {
          page: ctx.page,
          client: ctx.client,
          signal: ctx.signal,
          deadlineAt: ctx.deadlineAt,
          clock: ctx.runtime?.clock ?? ctx.clock,
          log: ctx.log,
        });
        if (!result || result.success !== true) {
          throw new PddCliError({
            code: 'E_GENERAL',
            message: '提交商品草稿未确认成功',
            detail: { stage: 'submit_draft', submit: result ?? null },
            exitCode: ExitCodes.GENERAL,
          });
        }
        return result;
      });

  await acquisition.clearCache(warnings, ctx.log);

  return {
    goods_id: draft.goodsId,
    goods_commit_id: draft.goodsCommitId,
    source_goods_id: sourceSpec.sourceGoodsId ?? acquisition.goodsId ?? fetchedSource.goodsID ?? null,
    status: draftOnly ? 'draft' : 'submitted',
    cost_template_id: selectedTemplate.id,
    source_title: preDraftPlan.source.goodsName,
    category_path: categorySearchText,
    property_mapping: {
      mapped_count: propertyMapping.plan.length,
      skipped_count: propertyMapping.skippedCount,
    },
    sku_preview_count: uploadedSkuPreviewPlan.length,
    image_transform: ctx.runtime?.env?.imageTransform ? 'enabled' : 'disabled',
    submit: submit ?? undefined,
    warnings,
  };
}
