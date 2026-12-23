import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
import { encodePropertyPlanOutbound } from '../../src/adapter/goods-publish/property-handlers.js';
import {
  validateDraftEditPayload,
  prepareEditPayload,
  normalizeDraftDetailResponse,
  verifyDraftDetail,
} from '../../src/services/goods-publish/draft-guard.js';

function makeValidPropertyPlan() {
  return [
    {
      templateModuleId: 8001,
      templatePid: 1001,
      pid: 2001,
      refPid: '101',
      name: '面料俗称',
      required: true,
      important: false,
      controlType: 1,
      valueType: 0,
      chooseMaxNum: 1,
      values: [{ vid: 10011, value: '棉' }],
    },
    {
      templateModuleId: 8001,
      templatePid: 1002,
      pid: 2002,
      refPid: '',
      name: '货号',
      required: false,
      important: false,
      controlType: 0,
      valueType: 0,
      chooseMaxNum: 1,
      values: [{ vid: null, value: 'TEE-2026' }],
    },
  ];
}

function makeValidSkuPricing() {
  return [
    {
      sourceSkuId: 'sku-w-110',
      specValues: { 颜色: '白色', 尺码: '110cm' },
      sourcePriceCents: 1470,
      groupPrice: '14.70',
      singlePrice: '25.80',
      stock: 10,
    },
    {
      sourceSkuId: 'sku-b-110',
      specValues: { 颜色: '黑色', 尺码: '110cm' },
      sourcePriceCents: 1600,
      groupPrice: '16.00',
      singlePrice: '28.00',
      stock: 0,
    },
  ];
}

function makeValidPreviewPlan() {
  return [
    { merchantColor: '白色', uploadedImageUrl: 'https://img.pddpic.com/uploaded-white.jpg?token=SECRET_IMG' },
    { merchantColor: '黑色', uploadedImageUrl: 'https://img.pddpic.com/uploaded-black.jpg?token=SECRET_IMG' },
  ];
}

function makeValidEditBody(overrides = {}) {
  return {
    goods_name: 'Pure Cotton Tee',
    gallery: [{ url: 'https://img.pddpic.com/carousel-1.jpg?uin=SECRET_UIN' }],
    cost_template_id: 3001,
    two_pieces_discount: 88,
    goods_properties: [
      { template_module_id: 8001, template_pid: 1001, pid: 2001, vid: 10011, value: 'formatted-label' },
      { template_module_id: 8001, template_pid: 1002, pid: 2002, value: 'TEE-2026' },
    ],
    skus: [
      {
        spec: [{ spec_value: '白色' }, { spec_value: '110' }],
        multi_price: 1470,
        price: 2580,
        quantity_delta: 10,
        thumb_url: 'https://img.pddpic.com/uploaded-white.jpg?token=SECRET_IMG',
      },
      {
        spec: [{ spec_value: '黑色' }, { spec_value: '110' }],
        multi_price: 1600,
        price: 2800,
        quantity_delta: 0,
        thumb_url: 'https://img.pddpic.com/uploaded-black.jpg?token=SECRET_IMG',
      },
    ],
    ...overrides,
  };
}

function makeValidationOptions(overrides = {}) {
  return {
    expectedCostTemplateId: 3001,
    expectedFullCountDiscountRate: 0.88,
    expectedPropertyPlan: makeValidPropertyPlan(),
    expectedSkuPricing: makeValidSkuPricing(),
    expectedSkuPreviewPlan: makeValidPreviewPlan(),
    ...overrides,
  };
}

describe('draft-guard', () => {
  describe('validateDraftEditPayload & prepareEditPayload', () => {
    it('matches structured SKU values intact, ignoring parent names and numeric IDs', () => {
      const body = makeValidEditBody();
      const options = makeValidationOptions();
      body.skus[0].spec = [{ spec_name: '白色' }, { spec_name: '165/88A', spec_id: 110 }];
      options.expectedSkuPricing[0].specValues.尺码 = '165/88A';
      assert.equal(validateDraftEditPayload(body, options).ok, true);
      options.expectedSkuPricing[0].specValues.尺码 = '110';
      assert.ok(validateDraftEditPayload(body, options).issues.includes('sku_combination_mismatch'));
    });

    it('matches full-width source spec values against normalized outbound SKU specs', () => {
      const body = makeValidEditBody();
      const options = makeValidationOptions();
      options.expectedSkuPricing[0].specValues.尺码 = '１１０ｃｍ';
      options.expectedSkuPricing[1].specValues.尺码 = '１１０ｃｍ';
      assert.equal(validateDraftEditPayload(body, options).ok, true);
    });

    it('injects cost_template_id and accepts valid payload including enumerated vid-only match, cm normalization, and stock=0', () => {
      const body = makeValidEditBody();
      delete body.cost_template_id;
      const prepared = prepareEditPayload(JSON.stringify(body), {
        ...makeValidationOptions(),
        costTemplateId: 3001,
        strictPayload: true,
      });
      assert.equal(prepared.body.cost_template_id, 3001);
      assert.equal(prepared.validation.ok, true);
      assert.deepEqual(prepared.validation.issues, []);
      assert.deepEqual(prepared.validation.summary, {
        gallery_count: 1,
        goods_property_count: 2,
        goods_property_expected_value_count: 2,
        goods_property_expected_enumerated_value_count: 1,
        goods_property_matched_value_count: 2,
        sku_count: 2,
        sku_thumb_count: 2,
      });
    });

    it('does not overwrite an existing mismatched cost_template_id in body and emits API-accurate hint', () => {
      const body = makeValidEditBody({ cost_template_id: 9999 });
      assert.throws(
        () => prepareEditPayload(JSON.stringify(body), {
          ...makeValidationOptions(),
          costTemplateId: 3001,
          strictPayload: true,
        }),
        (err) => err instanceof PddCliError
          && err.code === 'E_BUSINESS'
          && err.detail?.issues?.includes('cost_template_mismatch')
          && err.hint === '草稿 API 请求体与源商品数据不一致，已在请求发出前停止',
      );
    });

    it('validates control_type=18 ingredient properties by vid and optional/explicit table_info_dto percentage', () => {
      const ingredientProp = {
        templateModuleId: 8001,
        templatePid: 671428,
        pid: 16,
        refPid: '3292',
        name: '材质成分',
        required: true,
        important: false,
        controlType: 18,
        valueType: 0,
        chooseMaxNum: 7,
        values: [{ vid: 10571, value: '棉' }],
      };

      const validEmptyPct = validateDraftEditPayload(makeValidEditBody({
        goods_properties: [
          ...makeValidEditBody().goods_properties,
          {
            template_module_id: 8001,
            template_pid: 671428,
            pid: 16,
            ref_pid: 3292,
            vid: 10571,
            content: '棉',
            table_info_dto: { table_value_list: [{ value: null, unit: '%' }] },
          },
        ],
      }), makeValidationOptions({
        expectedPropertyPlan: [...makeValidPropertyPlan(), ingredientProp],
      }));
      assert.equal(validEmptyPct.ok, true);
      assert.equal(validEmptyPct.summary.goods_property_expected_enumerated_value_count, 2);
      assert.equal(validEmptyPct.summary.goods_property_matched_value_count, 3);

      const ingredientWithPct = {
        ...ingredientProp,
        values: [
          { vid: 10571, value: '棉', tableValue: '95' },
          { vid: 12962, value: '氨纶', tableValue: '5' },
        ],
      };
      const validExplicitPct = validateDraftEditPayload(makeValidEditBody({
        goods_properties: [
          ...makeValidEditBody().goods_properties,
          {
            template_module_id: 8001,
            template_pid: 671428,
            pid: 16,
            vid: 10571,
            content: '棉',
            table_info_dto: { table_value_list: [{ value: '95', unit: '%' }] },
          },
          {
            template_module_id: 8001,
            template_pid: 671428,
            pid: 16,
            vid: 12962,
            content: '氨纶',
            table_info_dto: { table_value_list: [{ value: 5, unit: '%' }] },
          },
        ],
      }), makeValidationOptions({
        expectedPropertyPlan: [...makeValidPropertyPlan(), ingredientWithPct],
      }));
      assert.equal(validExplicitPct.ok, true);

      const badPct = validateDraftEditPayload(makeValidEditBody({
        goods_properties: [
          ...makeValidEditBody().goods_properties,
          {
            template_module_id: 8001,
            template_pid: 671428,
            pid: 16,
            vid: 10571,
            content: '棉',
            table_info_dto: { table_value_list: [{ value: '80', unit: '%' }] },
          },
          {
            template_module_id: 8001,
            template_pid: 671428,
            pid: 16,
            vid: 12962,
            content: '氨纶',
            table_info_dto: { table_value_list: [{ value: '20', unit: '%' }] },
          },
        ],
      }), makeValidationOptions({
        expectedPropertyPlan: [...makeValidPropertyPlan(), ingredientWithPct],
      }));
      assert.equal(badPct.ok, false);
      assert.ok(badPct.issues.includes('goods_property_mismatch'));

      const unexpectedPct = validateDraftEditPayload(makeValidEditBody({
        goods_properties: [
          ...makeValidEditBody().goods_properties,
          {
            template_module_id: 8001,
            template_pid: 671428,
            pid: 16,
            vid: 10571,
            content: '棉',
            table_info_dto: { table_value_list: [{ value: '100', unit: '%' }] },
          },
        ],
      }), makeValidationOptions({
        expectedPropertyPlan: [...makeValidPropertyPlan(), ingredientProp],
      }));
      assert.equal(unexpectedPct.ok, false);
      assert.ok(unexpectedPct.issues.includes('goods_property_mismatch'));
    });

    it('rejects duplicate outbound parent_id/spec_id spec combinations', () => {
      const duplicateSpec = [
        { parent_id: 8640, parent_name: '颜色分类', spec_id: 49751, spec_name: '白色', spec_value: '白色', is_custom: 0 },
        { parent_id: 1445193069, parent_name: '参考分类', spec_id: 1445179317, spec_name: '110', spec_value: '110', is_custom: 0 },
      ];
      const body = makeValidEditBody({
        skus: [
          { ...makeValidEditBody().skus[0], spec: duplicateSpec },
          { ...makeValidEditBody().skus[1], spec: structuredClone(duplicateSpec) },
        ],
      });
      const checked = validateDraftEditPayload(body, makeValidationOptions());
      assert.equal(checked.ok, false);
      assert.ok(checked.issues.includes('sku_combination_duplicate'));
    });

    it('round-trips encodePropertyPlanOutbound across controlType 0, 1, and 18 and rejects unsupported controlType fail-closed', () => {
      const fullPlan = [
        ...makeValidPropertyPlan(),
        {
          templateModuleId: 8001,
          templatePid: 671428,
          pid: 16,
          refPid: '3292',
          name: '材质成分',
          required: true,
          important: false,
          controlType: 18,
          valueType: 0,
          chooseMaxNum: 7,
          values: [
            { vid: 10571, value: '棉', tableValue: '95.5' },
            { vid: 12962, value: '氨纶', tableValue: '4.5' },
          ],
        },
      ];
      const encodedProperties = encodePropertyPlanOutbound(fullPlan);
      const checked = validateDraftEditPayload(
        makeValidEditBody({ goods_properties: encodedProperties }),
        makeValidationOptions({ expectedPropertyPlan: fullPlan }),
      );
      assert.equal(checked.ok, true);
      assert.deepEqual(checked.issues, []);
      assert.equal(checked.summary.goods_property_expected_value_count, 4);
      assert.equal(checked.summary.goods_property_expected_enumerated_value_count, 3);
      assert.equal(checked.summary.goods_property_matched_value_count, 4);

      const unsupportedCheck = validateDraftEditPayload(
        makeValidEditBody(),
        makeValidationOptions({
          expectedPropertyPlan: [
            ...makeValidPropertyPlan(),
            {
              templateModuleId: 8001,
              templatePid: 9999,
              pid: 4001,
              refPid: '',
              name: '未知控件',
              controlType: 9,
              values: [{ vid: null, value: 'X' }],
            },
          ],
        }),
      );
      assert.equal(unsupportedCheck.ok, false);
      assert.ok(unsupportedCheck.issues.includes('unsupported_control_type'));
      assert.ok(unsupportedCheck.issues.includes('goods_property_mismatch'));
    });

    it('matches SKU thumb URLs for 颜色分类+参考分类, 色系, and non-standard inferred color dimensions (款式) while failing closed on ambiguity', () => {
      const refSizes = ['90', '100', '110', '120', '130', '140'];
      const refCheck = validateDraftEditPayload(
        makeValidEditBody({
          skus: refSizes.map((size) => ({
            spec: [{ spec_value: '黄色' }, { spec_value: size }],
            multi_price: 3940,
            price: 4380,
            quantity_delta: 1000,
            thumb_url: 'https://img.pddpic.com/uploaded-yellow.jpg',
          })),
        }),
        makeValidationOptions({
          expectedSkuPricing: refSizes.map((size, idx) => ({
            sourceSkuId: `sku-ref-${idx}`,
            specValues: { 颜色分类: '黄色', 参考分类: size },
            groupPrice: '39.40',
            singlePrice: '43.80',
            stock: 1000,
          })),
          expectedSkuPreviewPlan: [
            { merchantColor: '黄色', uploadedImageUrl: 'https://img.pddpic.com/uploaded-yellow.jpg' },
          ],
        }),
      );
      assert.equal(refCheck.ok, true);
      assert.deepEqual(refCheck.issues, []);

      const nonStandardPricing = [
        { sourceSkuId: 'sku-b-90', specValues: { 款式: '小熊款', 参考分类: '90' }, groupPrice: '29.00', singlePrice: '39.00', stock: 5 },
        { sourceSkuId: 'sku-b-100', specValues: { 款式: '小熊款', 参考分类: '100' }, groupPrice: '29.00', singlePrice: '39.00', stock: 5 },
        { sourceSkuId: 'sku-r-90', specValues: { 款式: '小兔款', 参考分类: '90' }, groupPrice: '29.00', singlePrice: '39.00', stock: 5 },
        { sourceSkuId: 'sku-r-100', specValues: { 款式: '小兔款', 参考分类: '100' }, groupPrice: '29.00', singlePrice: '39.00', stock: 5 },
      ];
      const nonStandardPreview = [
        { merchantColor: '小熊款', uploadedImageUrl: 'https://img.pddpic.com/uploaded-bear.jpg' },
        { merchantColor: '小兔款', uploadedImageUrl: 'https://img.pddpic.com/uploaded-rabbit.jpg' },
      ];
      const nonStandardSkus = [
        { spec: ['小熊款', '90'], multi_price: 2900, price: 3900, quantity_delta: 5, thumb_url: 'https://img.pddpic.com/uploaded-bear.jpg' },
        { spec: ['小熊款', '100'], multi_price: 2900, price: 3900, quantity_delta: 5, thumb_url: 'https://img.pddpic.com/uploaded-bear.jpg' },
        { spec: ['小兔款', '90'], multi_price: 2900, price: 3900, quantity_delta: 5, thumb_url: 'https://img.pddpic.com/uploaded-rabbit.jpg' },
        { spec: ['小兔款', '100'], multi_price: 2900, price: 3900, quantity_delta: 5, thumb_url: 'https://img.pddpic.com/uploaded-rabbit.jpg' },
      ];
      const nonStandardOk = validateDraftEditPayload(
        makeValidEditBody({ skus: nonStandardSkus }),
        makeValidationOptions({
          expectedSkuPricing: nonStandardPricing,
          expectedSkuPreviewPlan: nonStandardPreview,
        }),
      );
      assert.equal(nonStandardOk.ok, true);

      const nonStandardSwapped = validateDraftEditPayload(
        makeValidEditBody({
          skus: [
            { ...nonStandardSkus[0], thumb_url: 'https://img.pddpic.com/uploaded-rabbit.jpg' },
            ...nonStandardSkus.slice(1),
          ],
        }),
        makeValidationOptions({
          expectedSkuPricing: nonStandardPricing,
          expectedSkuPreviewPlan: nonStandardPreview,
        }),
      );
      assert.equal(nonStandardSwapped.ok, false);
      assert.ok(nonStandardSwapped.issues.includes('sku_thumb_url_mismatch'));

      const paletteOk = validateDraftEditPayload(
        makeValidEditBody({
          skus: [
            { spec: ['暖色', '90'], multi_price: 2900, price: 3900, quantity_delta: 5, thumb_url: 'https://img.pddpic.com/warm.jpg' },
          ],
        }),
        makeValidationOptions({
          expectedSkuPricing: [
            { sourceSkuId: 'sku-warm', specValues: { 色系: '暖色', 参考分类: '90' }, groupPrice: '29.00', singlePrice: '39.00', stock: 5 },
          ],
          expectedSkuPreviewPlan: [
            { merchantColor: '暖色', uploadedImageUrl: 'https://img.pddpic.com/warm.jpg' },
          ],
        }),
      );
      assert.equal(paletteOk.ok, true);

      const duplicateColor = validateDraftEditPayload(
        makeValidEditBody({
          skus: [
            { spec: ['白色', '条纹'], multi_price: 1470, price: 2580, quantity_delta: 10, thumb_url: 'https://img.pddpic.com/w.jpg' },
          ],
        }),
        makeValidationOptions({
          expectedSkuPricing: [
            { sourceSkuId: 'sku-dup', specValues: { 颜色: '白色', 花色: '条纹' }, groupPrice: '14.70', singlePrice: '25.80', stock: 10 },
          ],
          expectedSkuPreviewPlan: [
            { merchantColor: '白色', uploadedImageUrl: 'https://img.pddpic.com/w.jpg' },
          ],
        }),
      );
      assert.equal(duplicateColor.ok, false);
      assert.ok(duplicateColor.issues.includes('sku_thumb_url_mismatch'));

      const sizeOnlyRef = validateDraftEditPayload(
        makeValidEditBody({
          skus: [
            { spec: ['90'], multi_price: 1470, price: 2580, quantity_delta: 10, thumb_url: 'https://img.pddpic.com/90.jpg' },
            { spec: ['100'], multi_price: 1470, price: 2580, quantity_delta: 10, thumb_url: 'https://img.pddpic.com/100.jpg' },
          ],
        }),
        makeValidationOptions({
          expectedSkuPricing: [
            { sourceSkuId: 'sku-90', specValues: { 参考分类: '90' }, groupPrice: '14.70', singlePrice: '25.80', stock: 10 },
            { sourceSkuId: 'sku-100', specValues: { 参考分类: '100' }, groupPrice: '14.70', singlePrice: '25.80', stock: 10 },
          ],
          expectedSkuPreviewPlan: [
            { merchantColor: '90', uploadedImageUrl: 'https://img.pddpic.com/90.jpg' },
            { merchantColor: '100', uploadedImageUrl: 'https://img.pddpic.com/100.jpg' },
          ],
        }),
      );
      assert.equal(sizeOnlyRef.ok, false);
      assert.ok(sizeOnlyRef.issues.includes('sku_thumb_url_mismatch'));
    });

    it.each([
      { label: 'empty string body', rawBody: '', expectedFragment: '为空' },
      { label: 'null body', rawBody: null, expectedFragment: '为空' },
      { label: 'malformed JSON with secret URL', rawBody: '{https://img.pddpic.com/secret.jpg?uin=RAW_SECRET', expectedFragment: '不是 JSON' },
    ])('rejects $label with E_BUSINESS without leaking raw payload or URLs', ({ rawBody, expectedFragment }) => {
      let caught;
      try {
        prepareEditPayload(rawBody, { costTemplateId: 3001, strictPayload: true });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof PddCliError);
      assert.equal(caught.code, 'E_BUSINESS');
      assert.equal(caught.exitCode, ExitCodes.BUSINESS);
      assert.ok(caught.message.includes(expectedFragment));
      assert.equal(caught.message.includes('RAW_SECRET'), false);
      assert.equal(JSON.stringify(caught.detail).includes('RAW_SECRET'), false);
    });

    it.each([
      { label: 'title_empty', patchBody: { goods_name: '   ' }, expectedIssue: 'title_empty' },
      { label: 'no_images', patchBody: { gallery: [] }, expectedIssue: 'no_images' },
      { label: 'no_cost_template', patchBody: { cost_template_id: '' }, patchOpts: { expectedCostTemplateId: null }, expectedIssue: 'no_cost_template' },
      { label: 'cost_template_mismatch', patchBody: { cost_template_id: 9999 }, expectedIssue: 'cost_template_mismatch' },
      { label: 'full_count_discount_missing', patchBody: { two_pieces_discount: null }, expectedIssue: 'full_count_discount_missing' },
      { label: 'full_count_discount_mismatch', patchBody: { two_pieces_discount: 95 }, expectedIssue: 'full_count_discount_mismatch' },
      { label: 'no_skus', patchBody: { skus: [] }, expectedIssue: 'no_skus' },
      {
        label: 'sku_group_price_invalid',
        patchBody: { skus: [{ ...makeValidEditBody().skus[0], multi_price: 0 }, makeValidEditBody().skus[1]] },
        expectedIssue: 'sku_group_price_invalid',
      },
      {
        label: 'sku_single_price_invalid',
        patchBody: { skus: [{ ...makeValidEditBody().skus[0], price: -10 }, makeValidEditBody().skus[1]] },
        expectedIssue: 'sku_single_price_invalid',
      },
      {
        label: 'sku_stock_missing',
        patchBody: { skus: [{ ...makeValidEditBody().skus[0], quantity_delta: -1 }, makeValidEditBody().skus[1]] },
        expectedIssue: 'sku_stock_missing',
      },
      { label: 'goods_properties_missing', patchBody: { goods_properties: [] }, expectedIssue: 'goods_properties_missing' },
      {
        label: 'goods_property_mismatch on enumerated vid',
        patchBody: {
          goods_properties: [
            { template_module_id: 8001, template_pid: 1001, pid: 2001, vid: 99999, value: '棉' },
            { template_module_id: 8001, template_pid: 1002, pid: 2002, value: 'TEE-2026' },
          ],
        },
        expectedIssue: 'goods_property_mismatch',
      },
      {
        label: 'goods_property_mismatch on free-input text',
        patchBody: {
          goods_properties: [
            { template_module_id: 8001, template_pid: 1001, pid: 2001, vid: 10011, value: '棉' },
            { template_module_id: 8001, template_pid: 1002, pid: 2002, value: 'WRONG-SKU' },
          ],
        },
        expectedIssue: 'goods_property_mismatch',
      },
      {
        label: 'sku_combination_count_mismatch',
        patchBody: { skus: [makeValidEditBody().skus[0]] },
        expectedIssue: 'sku_combination_count_mismatch',
      },
      {
        label: 'sku_combination_mismatch',
        patchBody: {
          skus: [
            { ...makeValidEditBody().skus[0], spec: [{ spec_value: '红色' }, { spec_value: '110' }] },
            makeValidEditBody().skus[1],
          ],
        },
        expectedIssue: 'sku_combination_mismatch',
      },
      {
        label: 'sku_group_price_mismatch',
        patchBody: {
          skus: [
            { ...makeValidEditBody().skus[0], multi_price: 1500 },
            makeValidEditBody().skus[1],
          ],
        },
        expectedIssue: 'sku_group_price_mismatch',
      },
      {
        label: 'sku_single_price_mismatch',
        patchBody: {
          skus: [
            { ...makeValidEditBody().skus[0], price: 2590 },
            makeValidEditBody().skus[1],
          ],
        },
        expectedIssue: 'sku_single_price_mismatch',
      },
      {
        label: 'sku_stock_mismatch',
        patchBody: {
          skus: [
            { ...makeValidEditBody().skus[0], quantity_delta: 9 },
            makeValidEditBody().skus[1],
          ],
        },
        expectedIssue: 'sku_stock_mismatch',
      },
      {
        label: 'sku_thumb_url_missing',
        patchBody: {
          skus: [
            { ...makeValidEditBody().skus[0], thumb_url: '' },
            makeValidEditBody().skus[1],
          ],
        },
        expectedIssue: 'sku_thumb_url_missing',
      },
      {
        label: 'sku_thumb_url_mismatch (canonical bypass rejected)',
        patchBody: {
          skus: [
            { ...makeValidEditBody().skus[0], thumb_url: 'https://img.pddpic.com/reloaded-canonical.jpg' },
            makeValidEditBody().skus[1],
          ],
        },
        expectedIssue: 'sku_thumb_url_mismatch',
      },
    ])('detects outbound issue $label and redacts URLs/secrets from thrown error', ({ patchBody, patchOpts, expectedIssue }) => {
      const body = makeValidEditBody(patchBody);
      const opts = makeValidationOptions(patchOpts);
      const checked = validateDraftEditPayload(body, opts);
      assert.equal(checked.ok, false);
      assert.ok(checked.issues.includes(expectedIssue), JSON.stringify(checked.issues));

      let caught;
      try {
        prepareEditPayload(JSON.stringify(body), {
          ...opts,
          costTemplateId: body.cost_template_id,
          strictPayload: true,
        });
      } catch (err) {
        caught = err;
      }
      if (expectedIssue !== 'no_cost_template') {
        assert.ok(caught instanceof PddCliError);
        assert.equal(caught.code, 'E_BUSINESS');
        assert.ok(caught.detail.issues.includes(expectedIssue));
        const serialized = JSON.stringify({ message: caught.message, hint: caught.hint, detail: caught.detail });
        assert.equal(serialized.includes('SECRET_IMG'), false);
        assert.equal(serialized.includes('SECRET_UIN'), false);
        assert.equal(serialized.includes('https://img.pddpic.com'), false);
      }
    });
  });

  describe('normalizeDraftDetailResponse & verifyDraftDetail', () => {
    it.each([
      {
        label: 'result wrapper',
        response: { http_status: 200, http_ok: true, payload: { success: true, error_code: 1000000, result: { goods_name: 'Tee', cost_template_id: 3001, gallery: ['a'], two_pieces_discount: 88 } } },
        expectedPath: 'result',
      },
      {
        label: 'result.data wrapper',
        response: { success: true, result: { data: { goodsName: 'Tee', costTemplateId: 3001, gallery: ['a'] } } },
        expectedPath: 'result.data',
      },
      {
        label: 'data wrapper',
        response: { data: { goods_name: 'Tee', cost_template_id: 3001, gallery: ['a'] } },
        expectedPath: 'data',
      },
      {
        label: 'data.result wrapper',
        response: { data: { result: { goods_name: 'Tee', cost_template_id: 3001, gallery: ['a'] } } },
        expectedPath: 'data.result',
      },
      {
        label: 'flat root object',
        response: { goods_name: 'Tee', cost_template_id: 3001, gallery: ['a'] },
        expectedPath: 'root',
      },
    ])('normalizes available draft detail shape ($label) and tolerates omitted two_pieces_discount', ({ response, expectedPath }) => {
      const normalized = normalizeDraftDetailResponse(response);
      assert.equal(normalized.available, true);
      assert.equal(normalized.observation.candidate_path, expectedPath);

      const verified = verifyDraftDetail(response, {
        goodsCommitId: '7001',
        expectedCostTemplateId: 3001,
        expectedFullCountDiscountRate: 0.88,
        strictVerify: true,
      });
      assert.equal(verified.ok, true);
      assert.equal(verified.skipped, false);
      assert.deepEqual(verified.warnings, []);
    });

    it('normalizes live query/commit/detail shape with galleries, sku, size_spec_id=null and rejects empty galleries', () => {
      const liveDetailResponse = {
        success: true,
        errorCode: 0,
        result: {
          id: 208700604622,
          goods_name: '纯棉儿童套装',
          cost_template_id: 545736332677433,
          galleries: [{ url: 'https://img.pddpic.com/g1.jpg', type: 1 }],
          sku: [{ multi_price: 1790, price: 3340, quantity_delta: 10 }],
          two_pieces_discount: 95,
          size_spec_id: null,
          goods_property_list: null,
        },
      };
      const normalized = normalizeDraftDetailResponse(liveDetailResponse);
      assert.equal(normalized.available, true);
      assert.equal(normalized.data.gallery.length, 1);
      assert.equal(normalized.data.sku.length, 1);
      assert.equal(normalized.data.size_spec_id, null);

      const verified = verifyDraftDetail(liveDetailResponse, {
        goodsCommitId: '208700604622',
        expectedCostTemplateId: 545736332677433,
        expectedFullCountDiscountRate: 0.95,
        strictVerify: true,
      });
      assert.equal(verified.ok, true);
      assert.deepEqual(verified.issues, []);

      const flatNormalized = normalizeDraftDetailResponse({
        goods_name: '纯棉儿童套装',
        cost_template_id: 3001,
        galleries: [{ url: 'https://img.pddpic.com/g1.jpg' }],
      });
      assert.equal(flatNormalized.available, true);
      assert.equal(flatNormalized.observation.candidate_path, 'root');

      assert.throws(
        () => verifyDraftDetail({
          success: true,
          errorCode: 0,
          result: { ...liveDetailResponse.result, galleries: [] },
        }, {
          goodsCommitId: '208700604622',
          expectedCostTemplateId: 545736332677433,
          expectedFullCountDiscountRate: 0.95,
          strictVerify: true,
        }),
        (err) => err instanceof PddCliError && err.detail?.issues?.includes('no_images'),
      );

      // Mirrored galleries (10 type:1 + 10 type:2 with identical URLs) verify cleanly
      const mirroredGalleries = [
        ...Array.from({ length: 10 }, (_, idx) => ({ url: `https://img.pddpic.com/g-${idx}.jpg`, type: 1 })),
        ...Array.from({ length: 10 }, (_, idx) => ({ url: `https://img.pddpic.com/g-${idx}.jpg`, type: 2 })),
      ];
      const mirroredNormalized = normalizeDraftDetailResponse({
        success: true,
        errorCode: 0,
        result: { ...liveDetailResponse.result, galleries: mirroredGalleries },
      });
      assert.equal(mirroredNormalized.available, true);
      assert.equal(mirroredNormalized.data.gallery.length, 20);
      const mirroredVerified = verifyDraftDetail({
        success: true,
        errorCode: 0,
        result: { ...liveDetailResponse.result, galleries: mirroredGalleries },
      }, {
        goodsCommitId: '208700604622',
        expectedCostTemplateId: 545736332677433,
        expectedFullCountDiscountRate: 0.95,
        strictVerify: true,
      });
      assert.equal(mirroredVerified.ok, true);
      assert.deepEqual(mirroredVerified.issues, []);
    });

    it.each([
      {
        label: 'HTTP failure',
        response: { http_status: 500, http_ok: false, payload: { result: null } },
        expectedReason: 'http_failure',
      },
      {
        label: 'business failure (success=false)',
        response: { http_status: 200, http_ok: true, payload: { success: false, error_code: 40001, result: null } },
        expectedReason: 'business_failure',
      },
      {
        label: 'null result',
        response: { http_status: 200, http_ok: true, payload: { success: true, error_code: 1000000, result: null } },
        expectedReason: 'result_unavailable',
      },
      {
        label: 'transport error',
        response: new Error('network timeout'),
        expectedReason: 'transport_error',
      },
    ])('degrades $label to draft_verification_unavailable without false field-empty issues even under strictVerify', ({ response, expectedReason }) => {
      const verified = verifyDraftDetail(response, {
        goodsCommitId: '7001',
        expectedCostTemplateId: 3001,
        expectedFullCountDiscountRate: 0.88,
        strictVerify: true,
      });
      assert.equal(verified.ok, true);
      assert.equal(verified.skipped, true);
      assert.deepEqual(verified.issues, []);
      assert.deepEqual(verified.warnings, ['draft_verification_unavailable']);
      assert.equal(verified.observation.reason, expectedReason);
    });

    it.each([
      {
        label: 'E_AUTH_EXPIRED',
        err: new PddCliError({ code: 'E_AUTH_EXPIRED', message: 'expired', exitCode: ExitCodes.AUTH }),
      },
      {
        label: 'E_RATE_LIMIT',
        err: new PddCliError({ code: 'E_RATE_LIMIT', message: 'limited', exitCode: ExitCodes.RATE_LIMIT }),
      },
      {
        label: 'E_ABORTED',
        err: new PddCliError({ code: 'E_ABORTED', message: 'aborted', exitCode: ExitCodes.GENERAL }),
      },
      {
        label: 'E_TIMEOUT',
        err: new PddCliError({ code: 'E_TIMEOUT', message: 'timeout', exitCode: ExitCodes.NETWORK }),
      },
      {
        label: 'non-Error auth code object',
        err: { code: 'E_AUTH_EXPIRED', message: 'expired' },
        expectedExit: ExitCodes.AUTH,
      },
    ])('rethrows fatal readback error $label instead of degrading', ({ err, expectedExit }) => {
      assert.throws(
        () => verifyDraftDetail(err, { goodsCommitId: '7001', strictVerify: true }),
        (caught) => caught instanceof PddCliError
          && caught.code === err.code
          && caught.exitCode === (expectedExit ?? err.exitCode),
      );
    });

    it('rethrows when options.signal is aborted even for a generic Error', () => {
      const controller = new AbortController();
      controller.abort();
      const genericErr = new Error('aborted request');
      assert.throws(
        () => verifyDraftDetail(genericErr, { signal: controller.signal, strictVerify: true }),
        (caught) => caught === genericErr,
      );
    });

    it('verifies readback SKU count, multi_price, price, and stock against expectedSkuPricing', () => {
      const expectedSkuPricing = [
        { sourceSkuId: 's1', specValues: { 颜色分类: '黑色', 参考分类: '110cm' }, groupPrice: '17.90', singlePrice: '33.40', stock: 10 },
        { sourceSkuId: 's2', specValues: { 颜色分类: '雾霾蓝', 参考分类: '110cm' }, groupPrice: '18.50', singlePrice: '35.00', stock: 0 },
      ];
      const baseResult = {
        goods_name: 'Tee',
        cost_template_id: 3001,
        galleries: [{ url: 'https://img.pddpic.com/g1.jpg' }],
      };

      const matchedWithSpec = verifyDraftDetail({
        success: true,
        errorCode: 0,
        result: {
          ...baseResult,
          sku: [
            { spec: [{ spec_name: '黑色' }, { spec_name: '110' }], multi_price: 1790, price: 3340, quantity_delta: 10 },
            { spec: [{ spec_name: '雾霾蓝' }, { spec_name: '110' }], multi_price: 1850, price: 3500, quantity_delta: 0 },
          ],
        },
      }, { expectedCostTemplateId: 3001, expectedSkuPricing, strictVerify: true });
      assert.equal(matchedWithSpec.ok, true);

      // Reordered SKUs without spec still pass when pricing/stock multiset matches
      const matchedWithoutSpec = verifyDraftDetail({
        success: true,
        errorCode: 0,
        result: {
          ...baseResult,
          sku: [
            { multi_price: 1850, price: 3500, quantity_delta: 0 },
            { multi_price: 1790, price: 3340, quantity_delta: 10 },
          ],
        },
      }, { expectedCostTemplateId: 3001, expectedSkuPricing, strictVerify: true });
      assert.equal(matchedWithoutSpec.ok, true);

      // Dropped SKU fails with count mismatch
      const dropped = verifyDraftDetail({
        success: true,
        errorCode: 0,
        result: {
          ...baseResult,
          sku: [{ multi_price: 1790, price: 3340, quantity_delta: 10 }],
        },
      }, { expectedCostTemplateId: 3001, expectedSkuPricing, strictVerify: false });
      assert.equal(dropped.ok, false);
      assert.ok(dropped.issues.includes('sku_combination_count_mismatch'));

      // Group price mismatch
      assert.throws(
        () => verifyDraftDetail({
          success: true,
          errorCode: 0,
          result: {
            ...baseResult,
            sku: [
              { spec: [{ spec_name: '黑色' }, { spec_name: '110' }], multi_price: 1990, price: 3340, quantity_delta: 10 },
              { spec: [{ spec_name: '雾霾蓝' }, { spec_name: '110' }], multi_price: 1850, price: 3500, quantity_delta: 0 },
            ],
          },
        }, { expectedCostTemplateId: 3001, expectedSkuPricing, strictVerify: true }),
        (err) => err instanceof PddCliError && err.detail?.issues?.includes('sku_group_price_mismatch'),
      );

      // Single price mismatch
      assert.throws(
        () => verifyDraftDetail({
          success: true,
          errorCode: 0,
          result: {
            ...baseResult,
            sku: [
              { spec: [{ spec_name: '黑色' }, { spec_name: '110' }], multi_price: 1790, price: 3990, quantity_delta: 10 },
              { spec: [{ spec_name: '雾霾蓝' }, { spec_name: '110' }], multi_price: 1850, price: 3500, quantity_delta: 0 },
            ],
          },
        }, { expectedCostTemplateId: 3001, expectedSkuPricing, strictVerify: true }),
        (err) => err instanceof PddCliError && err.detail?.issues?.includes('sku_single_price_mismatch'),
      );

      // Stock mismatch (including null not coercing to 0)
      assert.throws(
        () => verifyDraftDetail({
          success: true,
          errorCode: 0,
          result: {
            ...baseResult,
            sku: [
              { spec: [{ spec_name: '黑色' }, { spec_name: '110' }], multi_price: 1790, price: 3340, quantity_delta: 10 },
              { spec: [{ spec_name: '雾霾蓝' }, { spec_name: '110' }], multi_price: 1850, price: 3500, quantity_delta: null },
            ],
          },
        }, { expectedCostTemplateId: 3001, expectedSkuPricing, strictVerify: true }),
        (err) => err instanceof PddCliError && err.detail?.issues?.includes('sku_stock_mismatch'),
      );

      // Omitted detail.sku is tolerated when not returned
      const withoutSkuField = verifyDraftDetail({
        success: true,
        errorCode: 0,
        result: baseResult,
      }, { expectedCostTemplateId: 3001, expectedSkuPricing, strictVerify: true });
      assert.equal(withoutSkuField.ok, true);
    });

    it.each([
      {
        label: 'confirmed title_empty',
        detail: { goods_name: '', cost_template_id: 3001, gallery: ['a'] },
        expectedIssue: 'title_empty',
      },
      {
        label: 'confirmed no_cost_template',
        detail: { goods_name: 'Tee', cost_template_id: null, gallery: ['a'] },
        expectedIssue: 'no_cost_template',
      },
      {
        label: 'confirmed cost_template_mismatch',
        detail: { goods_name: 'Tee', cost_template_id: 9999, gallery: ['a'] },
        expectedIssue: 'cost_template_mismatch',
      },
      {
        label: 'confirmed full_count_discount_mismatch',
        detail: { goods_name: 'Tee', cost_template_id: 3001, gallery: ['a'], two_pieces_discount: 95 },
        expectedIssue: 'full_count_discount_mismatch',
      },
      {
        label: 'confirmed no_images',
        detail: { goods_name: 'Tee', cost_template_id: 3001, gallery: [] },
        expectedIssue: 'no_images',
      },
    ])('rejects $label with E_BUSINESS under strictVerify', ({ detail, expectedIssue }) => {
      const response = { success: true, error_code: 1000000, result: detail };
      const nonStrict = verifyDraftDetail(response, {
        goodsCommitId: '7001',
        expectedCostTemplateId: 3001,
        expectedFullCountDiscountRate: 0.88,
        strictVerify: false,
      });
      assert.equal(nonStrict.ok, false);
      assert.ok(nonStrict.issues.includes(expectedIssue));

      assert.throws(
        () => verifyDraftDetail(response, {
          goodsCommitId: '7001',
          expectedCostTemplateId: 3001,
          expectedFullCountDiscountRate: 0.88,
          strictVerify: true,
        }),
        (err) => err instanceof PddCliError
          && err.code === 'E_BUSINESS'
          && err.exitCode === ExitCodes.BUSINESS
          && err.detail?.goods_commit_id === '7001'
          && err.detail?.issues?.includes(expectedIssue),
      );
    });
  });
});
