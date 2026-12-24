import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { describe, it, vi } from 'vitest';
import {
  createLiveMerchantDraftEditor,
} from '../../src/adapter/goods-publish/merchant-draft-editor.js';
import {
  GOODS_PUBLISH_CATEGORY_DETAIL,
  GOODS_PUBLISH_CATEGORY_IS_OPEN,
  GOODS_PUBLISH_COMMIT_DETAIL,
  GOODS_PUBLISH_CREATE_DRAFT,
  GOODS_PUBLISH_EDIT_DRAFT,
  GOODS_PUBLISH_QUERY_DECORATION,
  GOODS_PUBLISH_QUERY_SPEC_BY_NAME,
  GOODS_PUBLISH_SAVE_DECORATION,
  GOODS_PUBLISH_SIZE_SPEC_CLASS,
  GOODS_PUBLISH_SIZE_SPEC_META,
  GOODS_PUBLISH_SIZE_SPEC_POST,
  GOODS_PUBLISH_SUBMIT,
  GOODS_PUBLISH_TEMPLATE,
  GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY,
  GOODS_PUBLISH_UPLOAD_SIGNATURE,
} from '../../src/adapter/endpoints/goods-publish.js';
import {
  buildInitialPropertyPlan,
  convergeDynamicProperties,
} from '../../src/services/goods-publish/draft-planner.js';
import { prepareEditPayload, verifyDraftDetail } from '../../src/services/goods-publish/draft-guard.js';
import { createMemoryEndpointTransport, createTestCtx } from '../helpers/test-ctx.js';
import { createSampleRawPublishTemplate } from '../fixtures/test-data.js';
import { makeRawPublishProperty } from '../helpers/goods-publish.js';
import { captchaDetected, ExitCodes, PddCliError } from '../../src/infra/errors.js';

function makeInitialTemplate(goodsProperties = []) {
  return {
    id: 9001,
    modules: [{
      id: 8001,
      propertys: [{ ...makeRawPublishProperty(1001, 2001, '101', '面料俗称', ['棉']), goods_properties: goodsProperties }],
    }],
  };
}

function makeSimpleNormalizedTemplate() {
  return {
    ok: true,
    issues: [],
    propertysTid: 9001,
    properties: [{
      templateModuleId: 8001, templatePid: 1001, pid: 2001, refPid: '101', name: '面料俗称',
      required: true, important: false, controlType: 1, valueType: 0, chooseMaxNum: 1,
      values: [{ vid: 10011, value: '棉' }],
    }],
    specModule: null,
  };
}

function makeSimpleSaveArgs({
  goodsCommitId = '7003',
  goodsId = '5003',
  goodsName = 'Deco Check Tee',
  carousel = ['https://img.pddpic.com/c.jpg'],
  detailImgs = [],
  skus = [{ sourceSkuId: 's1', specValues: {}, groupPrice: '10.00', singlePrice: '20.00', stock: 5 }],
  warnings,
} = {}) {
  const initialTemplate = makeSimpleNormalizedTemplate();
  return {
    draft: { goodsCommitId, goodsId, catId: 15068, catIds: [1, 2, 15068, 0], cats: ['A', 'B', 'C', null] },
    plan: {
      source: { goodsName, carousel, detailImgs, skuDimensions: [], skus, goodsProperties: [{ name: '面料俗称', values: ['棉'], refPid: '101' }] },
      costTemplateId: 3001,
      pricingPlan: { marketPrice: '50.00', skuPricing: [{ sourceSkuId: 's1', specValues: {}, groupPrice: '10.00', singlePrice: '20.00', stock: 5 }] },
      skuPreviewPlan: [],
    },
    initialTemplate,
    initialPropertyPlan: { ok: true, issues: [], warnings: [], skippedCount: 0, propertysTid: 9001, plan: initialTemplate.properties },
    page: {},
    ...(warnings ? { warnings } : {}),
  };
}

function makeSimpleEditor(client, { carouselUrl = 'https://img.pddpic.com/c.jpg', ...overrides } = {}) {
  return createLiveMerchantDraftEditor({
    endpoint: client,
    throttleEnabled: false,
    convergeDynamic: convergeDynamicProperties,
    preparePayload: prepareEditPayload,
    verifyDetail: verifyDraftDetail,
    uploadCarousel: async () => ({ uploaded: [{ sourceIndex: 0, url: carouselUrl, width: 500, height: 500 }], warnings: [] }),
    ...overrides,
  });
}

function makeSimpleTransport(overrides = {}) {
  return createMemoryEndpointTransport({
    responses: {
      [GOODS_PUBLISH_TEMPLATE.name]: makeInitialTemplate([{ vid: 10011 }]),
      [GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY.name]: makeInitialTemplate(),
      [GOODS_PUBLISH_EDIT_DRAFT.name]: { success: true, errorCode: 0, result: true },
      [GOODS_PUBLISH_COMMIT_DETAIL.name]: {
        success: true,
        errorCode: 0,
        result: {
          id: 7003,
          goods_name: 'Deco Check Tee',
          cost_template_id: 3001,
          galleries: [{ url: 'https://img.pddpic.com/c.jpg', type: 1 }],
          sku: [{ multi_price: 1000, price: 2000, quantity_delta: 5 }],
        },
      },
      ...overrides,
    },
  });
}

describe('MerchantDraftEditorPort (API-first LiveMerchantDraftEditor)', () => {
  it('submitDraft runs pre/post risk checks, abortable write throttle, and EndpointPort with draft-saved-submit-rejected hint', async () => {
    const order = [];
    const transport = createMemoryEndpointTransport({
      responses: {
        [GOODS_PUBLISH_SUBMIT.name]: { success: true, error_code: 1000000 },
      },
    });
    const { client } = createTestCtx({ transport });
    const fakePage = { token: 'opaque-page' };

    const editor = createLiveMerchantDraftEditor({
      endpoint: client,
      throttleEnabled: false,
      checkRisk: async (_page, { phase }) => {
        order.push(`risk:${phase}`);
      },
    });

    const res = await editor.submitDraft({ goodsCommitId: '7001', goodsId: '5001' }, { page: fakePage });
    assert.deepEqual(res, { success: true });
    assert.deepEqual(order, ['risk:submit:before', 'risk:submit:after']);
    assert.equal(transport.calls.length, 1);
    assert.deepEqual(transport.calls[0].params, { goods_commit_id: '7001', goods_id: '5001' });

    order.length = 0;
    transport.set(GOODS_PUBLISH_SUBMIT.name, { success: false, error_code: 9876 });
    await assert.rejects(
      editor.submitDraft({ goodsCommitId: '7001', goodsId: '5001' }, { page: fakePage }),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.hint === '保存草稿已完成，但提交发布被平台拒绝'
        && err.detail?.errorCode === 9876,
    );
    assert.deepEqual(order, ['risk:submit:before']);

    const blockedEditor = createLiveMerchantDraftEditor({
      endpoint: client,
      throttleEnabled: false,
      checkRisk: async () => { throw captchaDetected({ phase: 'submit:before' }); },
    });
    transport.reset();
    await assert.rejects(
      blockedEditor.submitDraft({ goodsCommitId: '7001', goodsId: '5001' }, { page: fakePage }),
      { code: 'E_CAPTCHA_DOM' },
    );
    assert.equal(transport.calls.length, 0);

    const postBlockedEditor = createLiveMerchantDraftEditor({
      endpoint: client,
      throttleEnabled: false,
      checkRisk: async (_page, { phase }) => {
        if (phase === 'submit:after') throw captchaDetected({ phase });
      },
    });
    transport.set(GOODS_PUBLISH_SUBMIT.name, { success: true, error_code: 1000000 });
    await assert.rejects(
      postBlockedEditor.submitDraft({ goodsCommitId: '7001', goodsId: '5001' }, { page: fakePage }),
      (err) => err instanceof PddCliError
        && err.code === 'E_CAPTCHA_DOM'
        && err.detail?.phase === 'submit:after'
        && err.detail?.submit_request_sent === true
        && err.hint.includes('请勿盲目重复提交'),
    );
    assert.equal(transport.calls.length, 1);
  });

  it('default submitDraft skips /home/ DOM risk scanning and guards URL login redirects before and after submit', async () => {
    let currentUrl = 'https://mms.pinduoduo.com/home/';
    let locatorCalls = 0;
    let evaluateCalls = 0;
    const makeDomHandle = () => ({
      async isVisible() { return true; },
      async evaluate() {
        evaluateCalls += 1;
        return { tag: 'div', className: 'punish-notice-bar slider', role: 'dialog', width: 400, height: 200 };
      },
    });
    const page = {
      url: () => currentUrl,
      locator() {
        locatorCalls += 1;
        return {
          async count() { return 1; },
          nth() { return makeDomHandle(); },
          first() { return makeDomHandle(); },
        };
      },
      async evaluate() {
        evaluateCalls += 1;
        return null;
      },
    };
    const transport = createMemoryEndpointTransport({
      responses: { [GOODS_PUBLISH_SUBMIT.name]: { success: true, error_code: 1000000 } },
    });
    const { client } = createTestCtx({ transport });
    const editor = createLiveMerchantDraftEditor({ endpoint: client, throttleEnabled: false });

    const res = await editor.submitDraft({ goodsCommitId: '7001', goodsId: '5001' }, { page });
    assert.deepEqual(res, { success: true });
    assert.equal(locatorCalls, 0);
    assert.equal(evaluateCalls, 0);
    assert.equal(transport.calls.length, 1);

    currentUrl = 'https://mms.pinduoduo.com/login';
    transport.reset();
    await assert.rejects(
      editor.submitDraft({ goodsCommitId: '7001', goodsId: '5001' }, { page }),
      (err) => err instanceof PddCliError
        && err.code === 'E_AUTH_EXPIRED'
        && err.exitCode === ExitCodes.AUTH
        && err.detail?.phase === 'submit:before',
    );
    assert.equal(transport.calls.length, 0);
    assert.equal(locatorCalls, 0);
    assert.equal(evaluateCalls, 0);

    currentUrl = 'https://mms.pinduoduo.com/home/';
    transport.reset();
    transport.set(GOODS_PUBLISH_SUBMIT.name, () => {
      currentUrl = 'https://mms.pinduoduo.com/login';
      return { success: true, error_code: 1000000 };
    });
    await assert.rejects(
      editor.submitDraft({ goodsCommitId: '7001', goodsId: '5001' }, { page }),
      (err) => err instanceof PddCliError
        && err.code === 'E_AUTH_EXPIRED'
        && err.exitCode === ExitCodes.AUTH
        && err.detail?.phase === 'submit:after'
        && err.detail?.submit_request_sent === true
        && err.hint.includes('请勿盲目重复提交'),
    );
    assert.equal(transport.calls.length, 1);
    assert.equal(locatorCalls, 0);
    assert.equal(evaluateCalls, 0);
  });

  it('submitDraft write throttle interrupts wait immediately on AbortSignal', async () => {
    vi.useFakeTimers();
    const transport = createMemoryEndpointTransport({
      responses: { [GOODS_PUBLISH_SUBMIT.name]: { success: true } },
    });
    const { client } = createTestCtx({ transport });
    const editor = createLiveMerchantDraftEditor({
      endpoint: client,
      throttleEnabled: true,
      writeRateTokensPerMinute: 12,
      checkRisk: async () => {},
    });

    const controller = new AbortController();
    const pending = editor.submitDraft(
      { goodsCommitId: '7001', goodsId: '5001' },
      { page: {}, signal: controller.signal },
    );
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();

    await assert.rejects(
      pending,
      (err) => err instanceof PddCliError && err.code === 'E_TIMEOUT' && err.exitCode === ExitCodes.NETWORK,
    );
    assert.equal(transport.calls.length, 0);
  });

  async function openDraftWithSizeChart({ patchBody, specsOnly = false } = {}) {
    const baseTemplateRaw = createSampleRawPublishTemplate({ includeGoodsProperties: false });
    const [baseFabric, baseIngredients] = baseTemplateRaw.result.modules[0].propertys;
    baseFabric.name_alias = '面料俗称';
    baseFabric.is_important = false;
    baseIngredients.values.content.push({ vid: 12962, value: '氨纶' });
    const expandedTemplateRaw = structuredClone(baseTemplateRaw);
    expandedTemplateRaw.result.modules[0].propertys.push({
      id: 671499,
      pid: 99,
      ref_pid: '999',
      name_alias: '风格',
      required: true,
      is_important: false,
      control_type: 1,
      value_type: 0,
      choose_max_num: 1,
      values: { content: [{ vid: 9901, value: '休闲' }] },
    });

    const savedTemplate = structuredClone(expandedTemplateRaw);
    const [fabric, ingredients, style] = savedTemplate.result.modules[0].propertys;
    fabric.goods_properties = [{ vid: 100 }];
    ingredients.goods_properties = [
      { vid: 10571, table_info_vo: { table_value_list: [{ value: '95', unit: '%' }] } },
      { vid: 12962, table_info_vo: { table_value_list: [{ value: '5', unit: '%' }] } },
    ];
    style.goods_properties = [{ vid: 9901 }];
    const [color, size] = savedTemplate.result.spec_module.properties;
    color.goods_properties = [
      { p_unit: '', vid: 5001, v_value: '黑色', ref_pid: 843, parent_spec_id: 8640, spec_id: 49751,
        note: '', img_url: 'https://img.pddpic.com/sku-up-1.jpg', group_vo: { id: 1, name: '黑系' } },
      { p_unit: '', vid: null, v_value: '雾霾蓝', ref_pid: 843, parent_spec_id: 8640, spec_id: 31958274901,
        note: '', img_url: 'https://img.pddpic.com/sku-up-2.jpg', group_vo: null },
    ];
    size.goods_properties = [{
      p_unit: '', vid: 6001, v_value: '110', ref_pid: 951, parent_spec_id: 1445193069, spec_id: 1445179317,
      note: '', img_url: '', group_vo: { id: 15, name: '身高' },
    }];
    const transport = createMemoryEndpointTransport({
      responses: {
        [GOODS_PUBLISH_CATEGORY_DETAIL.name]: {
          success: true,
          errorCode: 0,
          result: {
            id: 15021,
            cat_id_1: 14966,
            cat_id_2: 14974,
            cat_id_3: 15021,
            cat_id_4: 0,
            cat_id_1_name: '童装/婴儿装/亲子装',
            cat_id_2_name: '儿童家居服',
            cat_id_3_name: '家居服套装',
            cat_id_4_name: '',
            price_range_ratio: 2.3,
            cat_qualification_detail: { inValid: false },
          },
        },
        [GOODS_PUBLISH_CATEGORY_IS_OPEN.name]: { success: true, errorCode: 0, result: { 15021: true } },
        [GOODS_PUBLISH_CREATE_DRAFT.name]: {
          success: true,
          errorCode: 0,
          result: { goods_commit_id: 208700604622, goods_id: 1042058493807 },
        },
        [GOODS_PUBLISH_TEMPLATE.name]: savedTemplate,
        [GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY.name]: expandedTemplateRaw,
        [GOODS_PUBLISH_QUERY_SPEC_BY_NAME.name]: { success: true, errorCode: 0, result: 31958274901 },
        [GOODS_PUBLISH_SIZE_SPEC_CLASS.name]: { success: true, errorCode: 0, result: { cat_id: 15021, leaf_class_id: 20, root_class_id: 19 } },
        [GOODS_PUBLISH_SIZE_SPEC_META.name]: { success: true, errorCode: 0, result: { groups: [{ id: 2, name: '中国码' }, { id: 9, name: '身高' }], elements: [] } },
        [GOODS_PUBLISH_SIZE_SPEC_POST.name]: { success: true, errorCode: 0, result: 363859086 },
        [GOODS_PUBLISH_UPLOAD_SIGNATURE.name]: { success: true, error_code: 1000000, result: { signature: 'SIGN_OK' } },
        [GOODS_PUBLISH_EDIT_DRAFT.name]: { success: true, errorCode: 0, result: true },
        [GOODS_PUBLISH_SAVE_DECORATION.name]: { success: true, errorCode: 0, result: true },
        [GOODS_PUBLISH_QUERY_DECORATION.name]: {
          success: true,
          errorCode: 0,
          result: {
            floor_list: [
              { type: 'image', content_list: [{ img_url: 'https://img.pddpic.com/d-up-1.jpg', width: 750, height: 1000 }] },
              { type: 'image', content_list: [{ img_url: 'https://img.pddpic.com/d-up-2.jpg', width: 750, height: 1000 }] },
            ],
          },
        },
        [GOODS_PUBLISH_COMMIT_DETAIL.name]: {
          success: true,
          errorCode: 0,
          result: {
            id: 208700604622,
            goods_name: '纯棉儿童家居服套装',
            cost_template_id: 545736332677433,
            galleries: [
              { url: 'https://img.pddpic.com/c-up-1.jpg', type: 1 },
              { url: 'https://img.pddpic.com/d-up-1.jpg', type: 2, width: 750, height: 1000 },
              { url: 'https://img.pddpic.com/d-up-2.jpg', type: 2, width: 750, height: 1000 },
            ],
            sku: [
              {
                spec: [{ spec_name: '黑色' }, { spec_name: '110' }],
                multi_price: 1790,
                price: 3340,
                quantity_delta: 10,
              },
              {
                spec: [{ spec_name: '雾霾蓝' }, { spec_name: '110' }],
                multi_price: 1790,
                price: 3340,
                quantity_delta: 0,
              },
            ],
            two_pieces_discount: 95,
            size_spec_id: null,
          },
        },
      },
    });
    const { client } = createTestCtx({ transport });

    const throttleLabels = [];
    const editor = createLiveMerchantDraftEditor({
      endpoint: client,
      throttleEnabled: false,
      writeThrottle: {
        run: async (label, fn) => {
          throttleLabels.push(label);
          return fn();
        },
      },
      convergeDynamic: specsOnly
        ? async () => ({ template: opened.initialTemplate, propertyPlan: { plan: [], warnings: [] } })
        : convergeDynamicProperties,
      preparePayload: (body, opts) => {
        patchBody?.(body);
        return prepareEditPayload(body, opts);
      },
      verifyDetail: verifyDraftDetail,
      uploadCarousel: async (urls, opts) => {
        const sig = await opts.getSignature({ bucketTag: 'mms-material-img' });
        assert.equal(sig.signature, 'SIGN_OK');
        assert.equal(urls.length, 1);
        return {
          uploaded: [{ sourceIndex: 0, url: 'https://img.pddpic.com/c-up-1.jpg', width: 800, height: 800 }],
          warnings: [],
        };
      },
      uploadSkuPreviews: async (previewPlan) => previewPlan.map((item, idx) => ({
        merchantColor: item.merchantColor,
        uploadedImageUrl: `https://img.pddpic.com/sku-up-${idx + 1}.jpg`,
        width: 500,
        height: 500,
      })),
      uploadDetail: async () => ({
        uploaded: [
          { sourceIndex: 0, url: 'https://img.pddpic.com/d-up-1.jpg', width: 750, height: 1000 },
          { sourceIndex: 1, url: 'https://img.pddpic.com/d-up-2.jpg', width: 750, height: 1000 },
        ],
        warnings: ['detail_image_download_partial'],
      }),
    });

    const source = {
      goodsName: '纯棉儿童家居服套装',
      catID: 15021,
      catID1: 14966,
      catID2: 14974,
      catID3: 15021,
      carousel: ['https://img.pddpic.com/c-src-1.jpg'],
      detailImgs: ['https://img.pddpic.com/d-src-1.jpg', 'https://img.pddpic.com/d-src-2.jpg'],
      skuDimensions: [
        { name: '颜色分类', values: [{ id: '1', text: '黑色' }, { id: '2', text: '雾霾蓝' }] },
        { name: '参考分类', values: [{ id: '3', text: '110cm' }] },
      ],
      skus: [
        { sourceSkuId: 's1', specValues: { 颜色分类: '黑色', 参考分类: '110cm' }, thumbUrl: 'https://img.pddpic.com/s1.jpg' },
        { sourceSkuId: 's2', specValues: { 颜色分类: '雾霾蓝', 参考分类: '110cm' }, thumbUrl: 'https://img.pddpic.com/s2.jpg' },
      ],
      goodsProperties: [
        { name: '面料俗称', values: ['棉'], refPid: '321' },
        { name: '材质成分', values: ['棉 95%', '氨纶 5%'], refPid: '3292' },
        { name: '风格', values: ['休闲'], refPid: '999' },
      ],
    };

    transport.queue(GOODS_PUBLISH_TEMPLATE.name, baseTemplateRaw);
    const opened = await editor.openDraft({ catId: 15021, source, page: {} });
    assert.equal(Object.hasOwn(opened.draft, 'apiMode'), false);
    assert.equal(opened.draft.goodsCommitId, '208700604622');
    assert.equal(opened.draft.goodsId, '1042058493807');
    assert.equal(opened.draft.categoryPath, '童装/婴儿装/亲子装 > 儿童家居服 > 家居服套装');
    assert.equal(opened.initialTemplate.specModule?.moduleId, 92008);

    const initialPropertyPlan = buildInitialPropertyPlan(source.goodsProperties, opened.initialTemplate);
    assert.equal(initialPropertyPlan.ok, true);

    const save = () => editor.populateAndSaveDraft({
      draft: opened.draft,
      plan: {
        source,
        costTemplateId: 545736332677433,
        pricingPlan: {
          marketPrice: '59.00',
          skuPricing: [
            { sourceSkuId: 's1', specValues: { 颜色分类: '黑色', 参考分类: '110cm' }, groupPrice: '17.90', singlePrice: '33.40', stock: 10 },
            { sourceSkuId: 's2', specValues: { 颜色分类: '雾霾蓝', 参考分类: '110cm' }, groupPrice: '17.90', singlePrice: '33.40', stock: 0 },
          ],
        },
        skuPreviewPlan: [
          { merchantColor: '黑色', sourceImageUrl: 'https://img.pddpic.com/s1.jpg' },
          { merchantColor: '雾霾蓝', sourceImageUrl: 'https://img.pddpic.com/s2.jpg' },
        ],
        fullCountDiscountRate: 0.95,
      },
      initialTemplate: opened.initialTemplate,
      initialPropertyPlan,
      page: {},
      warnings: [],
    });

    return { transport, source, ingredients, throttleLabels, save, color, size };
  }

  it('API-first default executes openDraft, dynamic property convergence, spec resolution, media upload, validated edit, decoration save, and commit detail readback without DOM', async () => {
    const { transport, ingredients, throttleLabels, save } = await openDraftWithSizeChart();
    const saved = await save();
    assert.ok(throttleLabels.includes('publish.create_draft'));
    assert.ok(throttleLabels.includes('publish.size_spec_post'));
    assert.ok(throttleLabels.includes('publish.save_draft'));
    assert.ok(throttleLabels.includes('publish.save_decoration'));
    assert.equal(transport.calls.filter((call) => call.spec === GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY).length, 2);
    const reads = transport.calls.filter((call) => call.spec === GOODS_PUBLISH_TEMPLATE);
    assert.equal(reads.length, 2);
    assert.deepEqual(reads[1].params, { cat_id: 15021, goods_commit_id: '208700604622', goods_id: '1042058493807' });
    assert.equal(saved.propertyMapping.plan.length, 3);
    assert.equal(saved.saved.success, true);
    assert.equal(saved.saved.verification.ok, true);
    assert.equal(saved.saved.verification.skipped, false);
    assert.ok(saved.warnings.includes('detail_image_download_partial'));

    const editCall = transport.calls.find((call) => call.spec === GOODS_PUBLISH_EDIT_DRAFT);
    assert.ok(editCall);
    const editBody = editCall.params.payload;
    assert.equal(editBody.market_price_in_yuan, '59.00');
    assert.equal(editBody.skus[0].multi_price_in_yuan, '17.90');
    assert.equal(editBody.skus[0].price_in_yuan, '33.40');
    assert.equal(editBody.size_spec_id, 363859086);
    assert.equal(editBody.size_parent_spec_id, 1445193069);
    assert.equal(editBody.is_size_change_casually, 0);
    assert.deepEqual(editBody.gallery, [
      { url: 'https://img.pddpic.com/c-up-1.jpg', type: 1, file_id: null },
      { url: 'https://img.pddpic.com/d-up-1.jpg', type: 2, file_id: null, width: 750, height: 1000 },
      { url: 'https://img.pddpic.com/d-up-2.jpg', type: 2, file_id: null, width: 750, height: 1000 },
    ]);
    assert.equal(Object.hasOwn(editBody, 'validate_message'), false);
    assert.equal(Object.hasOwn(editBody, 'crawlerInfo'), false);

    const sizeSpecPostCall = transport.calls.find((call) => call.spec === GOODS_PUBLISH_SIZE_SPEC_POST);
    assert.ok(sizeSpecPostCall);
    assert.deepEqual(sizeSpecPostCall.params.payload, {
      content: {
        meta: { groups: [{ id: 9 }], elements: [] },
        records: [{ values: { 9: '110' } }],
        pic_url: '',
      },
      status: 1,
      class_id: 20,
    });

    const decoCall = transport.calls.find((call) => call.spec === GOODS_PUBLISH_SAVE_DECORATION);
    assert.ok(decoCall);
    assert.equal(decoCall.params.decoration_floor_list.length, 2);
    assert.equal(decoCall.params.decoration_floor_list[0].content_list.length, 1);
    assert.equal(decoCall.params.decoration_floor_list[0].content_list[0].img_url, 'https://img.pddpic.com/d-up-1.jpg');
    assert.equal(decoCall.params.decoration_floor_list[1].content_list.length, 1);
    assert.equal(decoCall.params.decoration_floor_list[1].content_list[0].img_url, 'https://img.pddpic.com/d-up-2.jpg');
    assert.equal(transport.calls.some((call) => call.spec === GOODS_PUBLISH_QUERY_DECORATION), true);
    ingredients.goods_properties[0].table_info_vo.table_value_list[0].value = '90';
    await assert.rejects(save(), (err) => err.detail?.issue === 'saved_goods_property_mismatch'
      && err.detail?.matchedCount === 3 && err.detail?.expectedCount === 4);
  });

  it.each([
    ['missing size', body => body.goods_properties.pop(), 'spec_properties_mismatch'],
    ['missing group', body => { delete body.goods_properties.at(-1).group_id; }, 'spec_properties_mismatch'],
  ])('rejects %s before edit using independent expectations', async (_label, patchBody, issue) => {
    const { transport, save } = await openDraftWithSizeChart({ patchBody });
    await assert.rejects(save(), err => err.code === 'E_BUSINESS' && isDeepStrictEqual(err.detail?.issues, [issue]));
    assert.equal(transport.calls.some(call => call.spec === GOODS_PUBLISH_EDIT_DRAFT), false);
  });

  it('accepts mirrored custom color readback with vid: 0 and group_vo: {} while keeping invalid group_vo and standard vid: 0 fail-closed', async () => {
    const okScenario = await openDraftWithSizeChart();
    const customColorEntry = {
      ...okScenario.color.goods_properties[1],
      vid: 0,
      group_vo: {},
    };
    okScenario.color.goods_properties[1] = customColorEntry;
    okScenario.color.custom_goods_properties = [structuredClone(customColorEntry)];
    const saved = await okScenario.save();
    assert.equal(saved.saved.success, true);

    const badGroupScenario = await openDraftWithSizeChart();
    const badGroupEntry = {
      ...badGroupScenario.color.goods_properties[1],
      vid: 0,
      group_vo: { name: '自定义组' },
    };
    badGroupScenario.color.goods_properties[1] = badGroupEntry;
    badGroupScenario.color.custom_goods_properties = [structuredClone(badGroupEntry)];
    await assert.rejects(badGroupScenario.save(), (err) => err instanceof PddCliError
      && err.code === 'E_BUSINESS'
      && err.detail?.issue === 'saved_goods_property_mismatch'
      && isDeepStrictEqual(err.detail?.issues, ['spec_properties_mismatch']));

    const badStandardVidScenario = await openDraftWithSizeChart();
    badStandardVidScenario.color.goods_properties[0].vid = 0;
    await assert.rejects(badStandardVidScenario.save(), (err) => err instanceof PddCliError
      && err.code === 'E_BUSINESS'
      && err.detail?.issue === 'saved_goods_property_mismatch'
      && isDeepStrictEqual(err.detail?.issues, ['spec_properties_mismatch']));
  });

  it.each([
    ['missing size', ({ size }) => size.goods_properties.pop()],
    ['wrong group', ({ size }) => { size.goods_properties[0].group_vo.id = 99; }],
  ])('rejects %s in template readback without a regular property plan', async (_label, mutate) => {
    const scenario = await openDraftWithSizeChart({ specsOnly: true });
    mutate(scenario);
    await assert.rejects(scenario.save(), err => err.code === 'E_BUSINESS'
      && isDeepStrictEqual(err.detail?.issues, ['spec_properties_mismatch']));
    assert.equal(scenario.transport.calls.filter(call => call.spec === GOODS_PUBLISH_TEMPLATE).length, 2);
  });

  it.each([
    ['text floor', { type: 'text', content_list: [{ img_url: 'https://img.pddpic.com/d-up-2.jpg' }] }],
    ['duplicate image', { type: 'image', content_list: [{ img_url: 'https://img.pddpic.com/d-up-1.jpg' }] }],
  ])('rejects a decoration containing %s despite correct floor count', async (_label, replacement) => {
    const { transport, save } = await openDraftWithSizeChart();
    transport.responses[GOODS_PUBLISH_QUERY_DECORATION.name].result.floor_list[1] = replacement;
    await assert.rejects(save(), err => err.code === 'E_BUSINESS'
      && err.detail?.issue === 'detail_decoration_verification_failed');
  });

  it('stops on malformed detail upload results before either write', async () => {
    const transport = makeSimpleTransport();
    const editor = makeSimpleEditor(createTestCtx({ transport }).client, {
      uploadDetail: async () => ({ uploaded: [{ url: 'a' }, { url: ' ' }], warnings: [] }),
    });
    await assert.rejects(editor.populateAndSaveDraft(makeSimpleSaveArgs({ detailImgs: ['a', 'b'] })),
      { code: 'E_BUSINESS', detail: { issue: 'detail_upload_invalid' } });
    assert.equal(transport.calls.some(call => [GOODS_PUBLISH_EDIT_DRAFT, GOODS_PUBLISH_SAVE_DECORATION].includes(call.spec)), false);
  });

  it('rejects normalized size collisions after creation and before media upload or edit', async () => {
    const { transport, source, save } = await openDraftWithSizeChart();
    source.skuDimensions[1].values.push({ id: '4', text: '110' });
    source.skus[1].specValues.参考分类 = '110';
    await assert.rejects(save(), (err) => err.code === 'E_BUSINESS'
      && err.detail?.reason === 'duplicate_normalized_value');
    const calls = transport.calls.map((call) => call.spec);
    assert.equal(calls.filter((spec) => spec === GOODS_PUBLISH_CREATE_DRAFT).length, 1);
    assert.equal(calls.includes(GOODS_PUBLISH_UPLOAD_SIGNATURE), false);
    assert.equal(calls.includes(GOODS_PUBLISH_EDIT_DRAFT), false);
  });

  it.each([
    ['missing group', GOODS_PUBLISH_SIZE_SPEC_META, { groups: [] }],
    ['missing record ID', GOODS_PUBLISH_SIZE_SPEC_POST, null],
  ])('keeps the size chart disabled on a successful response with %s', async (_label, endpoint, result) => {
    const { transport, save } = await openDraftWithSizeChart();
    transport.set(endpoint.name, { success: true, errorCode: 0, result });
    await save();
    const posted = transport.calls.some((call) => call.spec === GOODS_PUBLISH_SIZE_SPEC_POST);
    assert.equal(posted, endpoint === GOODS_PUBLISH_SIZE_SPEC_POST);
    const edit = transport.calls.find((call) => call.spec === GOODS_PUBLISH_EDIT_DRAFT);
    const body = edit.params.payload;
    assert.equal(body.size_spec_id, null);
    assert.equal(body.is_size_spec_sync_detail, 0);
    assert.equal(Object.hasOwn(body, 'size_parent_spec_id'), false);
    assert.equal(Object.hasOwn(body, 'is_size_change_casually'), false);
  });

  it('API-first fails closed on silent detail decoration drop (floor_list empty/short) and degrades gracefully on query transport failure', async () => {
    const baseArgs = makeSimpleSaveArgs({
      detailImgs: ['https://img.pddpic.com/d1.jpg?tok=SECRET_D1', 'https://img.pddpic.com/d2.jpg?tok=SECRET_D2'],
      warnings: [],
    });
    const makeDecoEditor = (client) => makeSimpleEditor(client, {
      uploadDetail: async () => ({
        uploaded: [
          { sourceIndex: 0, url: 'https://img.pddpic.com/d1.jpg?tok=SECRET_D1', width: 750, height: 1000 },
          { sourceIndex: 1, url: 'https://img.pddpic.com/d2.jpg?tok=SECRET_D2', width: 750, height: 1000 },
        ],
        warnings: [],
      }),
    });
    const decoResponses = (queryDecoResponse) => ({
      [GOODS_PUBLISH_SAVE_DECORATION.name]: { success: true, errorCode: 0, result: true },
      [GOODS_PUBLISH_QUERY_DECORATION.name]: queryDecoResponse,
    });

    const dropCtx = createTestCtx({ transport: makeSimpleTransport(decoResponses({ success: true, errorCode: 0, result: null })) });
    await assert.rejects(
      makeDecoEditor(dropCtx.client).populateAndSaveDraft(baseArgs),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.detail?.issue === 'detail_decoration_verification_failed'
        && err.detail?.expected_count === 2
        && err.detail?.actual_count === 0
        && !JSON.stringify({ message: err.message, hint: err.hint, detail: err.detail }).includes('SECRET_D1')
        && !JSON.stringify({ message: err.message, hint: err.hint, detail: err.detail }).includes('pddpic.com'),
    );

    const warnCtx = createTestCtx({
      transport: makeSimpleTransport({
        ...decoResponses(() => { throw new Error('network hiccup'); }),
        [GOODS_PUBLISH_COMMIT_DETAIL.name]: {
          success: true,
          errorCode: 0,
          result: {
            id: 7003,
            goods_name: 'Deco Check Tee',
            cost_template_id: 3001,
            galleries: [
              { url: 'https://img.pddpic.com/c.jpg', type: 1 },
              { url: 'https://img.pddpic.com/d1.jpg', type: 2 },
              { url: 'https://img.pddpic.com/d2.jpg', type: 2 },
            ],
            sku: [{ multi_price: 1000, price: 2000, quantity_delta: 5 }],
          },
        },
      }),
    });
    const degraded = await makeDecoEditor(warnCtx.client).populateAndSaveDraft(baseArgs);
    assert.equal(degraded.saved.success, true);
    assert.ok(degraded.warnings.includes('detail_decoration_verification_unavailable'));

    const droppedDetailGalleryCtx = createTestCtx({
      transport: makeSimpleTransport(decoResponses({
        success: true,
        errorCode: 0,
        result: {
          floor_list: [
            { type: 'image', content_list: [{ img_url: 'https://img.pddpic.com/d1.jpg' }] },
            { type: 'image', content_list: [{ img_url: 'https://img.pddpic.com/d2.jpg' }] },
          ],
        },
      })),
    });
    await assert.rejects(
      makeDecoEditor(droppedDetailGalleryCtx.client).populateAndSaveDraft(baseArgs),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.detail?.issues?.includes('detail_gallery_dropped'),
    );

    for (const err of [
      new PddCliError({ code: 'E_AUTH_EXPIRED', message: 'auth expired', exitCode: ExitCodes.AUTH }),
      new PddCliError({ code: 'E_RATE_LIMIT', message: 'rate limit', exitCode: ExitCodes.RATE_LIMIT }),
      new PddCliError({ code: 'E_ABORTED', message: 'aborted', exitCode: ExitCodes.GENERAL }),
      new PddCliError({ code: 'E_TIMEOUT', message: 'timeout', exitCode: ExitCodes.NETWORK }),
    ]) {
      const fatalDecoCtx = createTestCtx({ transport: makeSimpleTransport(decoResponses(() => { throw err; })) });
      await assert.rejects(
        makeDecoEditor(fatalDecoCtx.client).populateAndSaveDraft(makeSimpleSaveArgs({
          detailImgs: ['https://img.pddpic.com/d1.jpg', 'https://img.pddpic.com/d2.jpg'],
          warnings: [],
        })),
        (caught) => caught === err,
      );

      const fatalDetailCtx = createTestCtx({
        transport: makeSimpleTransport({ [GOODS_PUBLISH_COMMIT_DETAIL.name]: () => { throw err; } }),
      });
      await assert.rejects(
        makeSimpleEditor(fatalDetailCtx.client).populateAndSaveDraft(makeSimpleSaveArgs({ warnings: [] })),
        (caught) => caught === err,
      );
    }

    const decoController = new AbortController();
    const genericDecoErr = new Error('transient');
    const abortedDecoCtx = createTestCtx({
      transport: makeSimpleTransport(decoResponses(() => {
        decoController.abort();
        throw genericDecoErr;
      })),
    });
    await assert.rejects(
      makeDecoEditor(abortedDecoCtx.client).populateAndSaveDraft({
        ...makeSimpleSaveArgs({
          detailImgs: ['https://img.pddpic.com/d1.jpg', 'https://img.pddpic.com/d2.jpg'],
          warnings: [],
        }),
        signal: decoController.signal,
      }),
      (caught) => caught === genericDecoErr,
    );

    const detailController = new AbortController();
    const genericDetailErr = new Error('transient');
    const abortedDetailCtx = createTestCtx({
      transport: makeSimpleTransport({
        [GOODS_PUBLISH_COMMIT_DETAIL.name]: () => {
          detailController.abort();
          throw genericDetailErr;
        },
      }),
    });
    await assert.rejects(
      makeSimpleEditor(abortedDetailCtx.client).populateAndSaveDraft({
        ...makeSimpleSaveArgs({ warnings: [] }),
        signal: detailController.signal,
      }),
      (caught) => caught === genericDetailErr,
    );
  });

  const categoryPath = {
    id: 15068,
    cat_id_1: 14966,
    cat_id_2: 14994,
    cat_id_3: 15068,
    cat_id_4: 0,
    cat_id_1_name: '童装',
    cat_id_2_name: '套装',
    cat_id_3_name: '套装',
    cat_qualification_detail: { inValid: false },
  };

  it.each([
    ['missing cat_qualification_detail', { ...categoryPath, cat_qualification_detail: undefined }, 'qualification_missing'],
    ['missing inValid field', { ...categoryPath, cat_qualification_detail: {} }, 'qualification_missing'],
    ['explicitly invalid qualification', { ...categoryPath, cat_qualification_detail: { inValid: true } }, undefined],
  ])('API-first fails closed before create_new on %s', async (_label, result, expectedReason) => {
    const transport = createMemoryEndpointTransport({
      responses: {
        [GOODS_PUBLISH_CATEGORY_DETAIL.name]: { success: true, errorCode: 0, result },
      },
    });
    const { client } = createTestCtx({ transport });
    const editor = createLiveMerchantDraftEditor({ endpoint: client, throttleEnabled: false });

    await assert.rejects(
      editor.openDraft({ catId: 15068, source: {}, page: {} }),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.detail?.issue === 'category_qualification_invalid'
        && err.detail?.reason === expectedReason,
    );
    assert.equal(transport.calls.length, 1);
  });

  it('API-first fails closed on category_not_open_to_mall and pre-write payload guard without calling EDIT_DRAFT', async () => {
    const transport = createMemoryEndpointTransport({
      responses: {
        [GOODS_PUBLISH_CATEGORY_DETAIL.name]: { success: true, errorCode: 0, result: { ...categoryPath, cat_qualification_detail: { inValid: false } } },
        [GOODS_PUBLISH_CATEGORY_IS_OPEN.name]: { success: true, errorCode: 0, result: { 15068: false } },
      },
    });
    const { client } = createTestCtx({ transport });
    const editor = createLiveMerchantDraftEditor({ endpoint: client, throttleEnabled: false });

    await assert.rejects(
      editor.openDraft({ catId: 15068, source: {}, page: {} }),
      (err) => err instanceof PddCliError && err.detail?.issue === 'category_not_open_to_mall',
    );
    assert.equal(transport.calls.some((c) => c.spec === GOODS_PUBLISH_CREATE_DRAFT), false);

    transport.reset();
    transport.set(GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY.name, makeInitialTemplate());
    const guardEditor = makeSimpleEditor(client, {
      preparePayload: () => {
        throw new PddCliError({
          code: 'E_BUSINESS',
          message: 'guard blocked',
          detail: { issues: ['goods_property_mismatch'] },
          exitCode: ExitCodes.BUSINESS,
        });
      },
    });

    await assert.rejects(
      guardEditor.populateAndSaveDraft(makeSimpleSaveArgs({ goodsCommitId: '7001', goodsId: '5001', goodsName: 'Tee', skus: [] })),
      (err) => err instanceof PddCliError && err.detail?.issues?.includes('goods_property_mismatch'),
    );
    assert.equal(transport.calls.some((c) => c.spec === GOODS_PUBLISH_EDIT_DRAFT), false);
    assert.equal(transport.calls.some((c) => c.spec === GOODS_PUBLISH_SAVE_DECORATION), false);
  });

  it.each([
    ['empty hierarchy', { cat_qualification_detail: { inValid: false } }],
    ['missing leaf', { ...categoryPath, cat_id_3: 0, cat_id_3_name: null }],
    ['wrong leaf', { ...categoryPath, cat_id_3: 15021 }],
    ['missing middle level', { ...categoryPath, cat_id_2: 0, cat_id_2_name: null }],
    ['missing level name', { ...categoryPath, cat_id_2_name: '  ' }],
    ['name without ID', { ...categoryPath, cat_id_4_name: '多余层级' }],
    ['requested category is a parent', { ...categoryPath, cat_id_4: 15069, cat_id_4_name: '下级' }],
  ])('stops before create_new for an invalid category path: %s', async (_label, result) => {
    const transport = createMemoryEndpointTransport({
      responses: {
        [GOODS_PUBLISH_CATEGORY_DETAIL.name]: { success: true, errorCode: 0, result },
        [GOODS_PUBLISH_CATEGORY_IS_OPEN.name]: { success: true, errorCode: 0, result: { 15068: true } },
      },
    });
    const { client } = createTestCtx({ transport });
    const editor = createLiveMerchantDraftEditor({ endpoint: client, throttleEnabled: false });

    await assert.rejects(
      editor.openDraft({ catId: 15068, source: {}, page: {} }),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.detail?.issue === 'category_hierarchy_missing',
    );
    assert.equal(transport.calls.some((call) => call.spec === GOODS_PUBLISH_CREATE_DRAFT), false);
  });

  it.each([
    ['goods_commit_id', { goods_id: 1042 }],
    ['goods_id', { goods_commit_id: 2087 }],
    ['both identifiers', { goods_commit_id: '', goods_id: null }],
  ])('stops before template loading when create_new lacks %s', async (_label, result) => {
    const transport = createMemoryEndpointTransport({
      responses: {
        [GOODS_PUBLISH_CATEGORY_DETAIL.name]: { success: true, errorCode: 0, result: categoryPath },
        [GOODS_PUBLISH_CATEGORY_IS_OPEN.name]: { success: true, errorCode: 0, result: { 15068: true } },
        [GOODS_PUBLISH_CREATE_DRAFT.name]: { success: true, errorCode: 0, result },
      },
    });
    const { client } = createTestCtx({ transport });
    const editor = createLiveMerchantDraftEditor({ endpoint: client, throttleEnabled: false });

    await assert.rejects(
      editor.openDraft({ catId: 15068, source: {}, page: {} }),
      (err) => err instanceof PddCliError && err.code === 'E_NETWORK'
        && err.detail?.endpoint === GOODS_PUBLISH_CREATE_DRAFT.name,
    );
    assert.equal(transport.calls.filter((call) => call.spec === GOODS_PUBLISH_CREATE_DRAFT).length, 1);
    assert.equal(transport.calls.some((call) => call.spec === GOODS_PUBLISH_TEMPLATE), false);
  });

  it('API-first single-SKU publish with empty skuPreviewPlan passes real prepareEditPayload without sku_thumb_url_missing', async () => {
    const transport = makeSimpleTransport({
      [GOODS_PUBLISH_COMMIT_DETAIL.name]: {
        success: true,
        errorCode: 0,
        result: {
          id: 7002,
          goods_name: 'Single SKU Tee',
          cost_template_id: 3001,
          galleries: [{ url: 'https://img.pddpic.com/c-single.jpg', type: 1 }],
          sku: [{ multi_price: 1000, price: 2000, quantity_delta: 5 }],
        },
      },
    });
    const { client } = createTestCtx({ transport });
    const editor = makeSimpleEditor(client, { carouselUrl: 'https://img.pddpic.com/c-single.jpg' });
    const result = await editor.populateAndSaveDraft(makeSimpleSaveArgs({
      goodsCommitId: '7002',
      goodsId: '5002',
      goodsName: 'Single SKU Tee',
      carousel: ['https://img.pddpic.com/c-single.jpg'],
    }));

    assert.equal(result.saved.success, true);
    assert.equal(result.saved.verification.ok, true);
    assert.deepEqual(result.uploadedSkuPreviewPlan, []);
    assert.equal(transport.calls.some((c) => c.spec === GOODS_PUBLISH_EDIT_DRAFT), true);
  });
});
