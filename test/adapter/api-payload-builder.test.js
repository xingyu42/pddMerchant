import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
import {
  SPEC_DIMENSION_ROLES,
  classifySpecDimensionRole,
  classifySpecDimensions,
  isStandardSizeToken,
  resolvePreviewColorDimension,
} from '../../src/adapter/goods-publish/draft-contract.js';
import {
  buildApiEditPayload,
  buildDecorationFloorList,
  resolveApiSpecIds,
} from '../../src/adapter/goods-publish/api-payload-builder.js';
import {
  encodeTemplateQueryPropertyList,
  readApiDynamicPropertyTemplate,
} from '../../src/adapter/goods-publish/api-dynamic-properties.js';
import { validateDraftEditPayload } from '../../src/services/goods-publish/draft-guard.js';

function makeCat15068SpecModule() {
  return {
    moduleId: 92008,
    properties: [
      {
        templateModuleId: 92008,
        templatePid: 671071,
        pid: 232,
        refPid: '843',
        name: '颜色分类',
        parentSpecId: 8640,
        required: true,
        chooseMaxNum: 50,
        values: [
          { vid: 60465, value: '黑色', specId: 49751, group: { id: 3, name: '黑色系' } },
          { vid: 60466, value: '黄色', specId: 49755, group: { id: 6, name: '黄色系' } },
        ],
      },
      {
        templateModuleId: 92008,
        templatePid: 671072,
        pid: 251,
        refPid: '951',
        name: '参考分类',
        parentSpecId: 1445193069,
        required: true,
        chooseMaxNum: 50,
        values: [
          { vid: 73590, value: '48', specId: 1445160001, group: { id: 15, name: '身高' } },
          { vid: 73596, value: '90', specId: 1445166768, group: { id: 15, name: '身高' } },
          { vid: 73598, value: '100', specId: 1445174379, group: { id: 15, name: '身高' } },
          { vid: 73600, value: '110', specId: 1445179317, group: { id: 15, name: '身高' } },
          { vid: 73602, value: '120', specId: 1445167724, group: { id: 15, name: '身高' } },
          { vid: 73604, value: '130', specId: 1445193071, group: { id: 15, name: '身高' } },
          { vid: 73606, value: '140', specId: 1445161944, group: { id: 15, name: '身高' } },
          { vid: 73701, value: '1#', specId: 1445200001, group: { id: 16, name: '国际标准' } },
          { vid: 73702, value: '2#', specId: 1445200002, group: { id: 16, name: '国际标准' } },
          { vid: 73703, value: '3#', specId: 1445200003, group: { id: 16, name: '国际标准' } },
          { vid: 73704, value: '4#', specId: 1445200004, group: { id: 16, name: '国际标准' } },
        ],
      },
    ],
  };
}

describe('draft-contract spec dimension role helpers', () => {
  const makeRealCat15021Dimensions = () => [
    {
      name: '颜色分类',
      specKeyId: '121',
      values: [{ id: '49755', text: '黄色' }],
    },
    {
      name: '参考分类',
      specKeyId: '405',
      values: [
        { id: '1445161944', text: '140' },
        { id: '1445166768', text: '90' },
        { id: '1445167724', text: '120' },
        { id: '1445174379', text: '100' },
        { id: '1445179317', text: '110' },
        { id: '1445193071', text: '130' },
      ],
    },
  ];

  it('recognizes standard clothing and kids size tokens while rejecting non-size tokens', () => {
    for (const token of [
      '59', '66', '73', '80', '90', '100', '110', '120', '130', '140', '150', '160', '175', '190',
      '110cm', '110 CM', '120厘米', '90码', '38码',
      'XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', '3XL', '4XL', '5XL', 'XL码',
      '均码', '大码', '165/88A',
    ]) {
      assert.equal(isStandardSizeToken(token), true, `expected size token: ${token}`);
    }

    for (const token of [
      '', '1', '2', '10', '50', '090', '200', '2026', '10cm', '300cm',
      '单件装', '买一送一', '基础版', '黄色', '白色', '小熊款', 'SS', '7XL',
    ]) {
      assert.equal(isStandardSizeToken(token), false, `expected non-size token: ${token}`);
    }
  });

  it('classifies dimension roles cleanly and requires a paired color dimension for value-inferred sizes', () => {
    const [colorDim, refSizeDim] = makeRealCat15021Dimensions();
    assert.equal(classifySpecDimensionRole(colorDim), SPEC_DIMENSION_ROLES.COLOR);
    assert.equal(classifySpecDimensionRole({ name: '色系', values: ['暖色'] }), SPEC_DIMENSION_ROLES.COLOR);
    assert.equal(classifySpecDimensionRole({ name: '码数', values: ['M'] }), SPEC_DIMENSION_ROLES.SIZE);
    assert.equal(classifySpecDimensionRole({ name: '规格', values: ['L'] }), SPEC_DIMENSION_ROLES.SIZE);

    assert.equal(classifySpecDimensionRole(refSizeDim), SPEC_DIMENSION_ROLES.CUSTOM);
    assert.equal(classifySpecDimensionRole(refSizeDim, { hasColorDimension: true }), SPEC_DIMENSION_ROLES.SIZE);

    assert.equal(
      classifySpecDimensionRole(
        { name: '参考分类', values: [{ id: '1', text: '90' }, { id: '2', text: '加厚款' }] },
        { hasColorDimension: true },
      ),
      SPEC_DIMENSION_ROLES.CUSTOM,
    );
  });

  it('classifies real catId=15021 颜色分类 + 参考分类 dimensions and thumbUrl-inferred color pairs', () => {
    const realDims = makeRealCat15021Dimensions();
    const classified = classifySpecDimensions(realDims);
    assert.equal(classified.color?.name, '颜色分类');
    assert.equal(classified.size?.name, '参考分类');
    assert.deepEqual(classified.unsupported, []);
    assert.deepEqual(
      classified.entries.map(({ name, role }) => ({ name, role })),
      [
        { name: '颜色分类', role: 'color' },
        { name: '参考分类', role: 'size' },
      ],
    );

    const inferredDims = [
      { name: '款式', values: [{ id: '1', text: '小熊款' }, { id: '2', text: '小兔款' }] },
      { name: '参考分类', values: [{ id: '90', text: '90' }, { id: '100', text: '100' }] },
    ];
    const inferredSkus = [
      { specValues: { 款式: '小熊款', 参考分类: '90' }, thumbUrl: 'https://img.pddpic.com/bear.jpg' },
      { specValues: { 款式: '小熊款', 参考分类: '100' }, thumbUrl: 'https://img.pddpic.com/bear.jpg' },
      { specValues: { 款式: '小兔款', 参考分类: '90' }, thumbUrl: 'https://img.pddpic.com/rabbit.jpg' },
      { specValues: { 款式: '小兔款', 参考分类: '100' }, thumbUrl: 'https://img.pddpic.com/rabbit.jpg' },
    ];
    const resolvedColor = resolvePreviewColorDimension({ skuDimensions: inferredDims, skus: inferredSkus });
    assert.equal(resolvedColor.ok, true);
    assert.equal(resolvedColor.name, '款式');
    assert.equal(resolvedColor.source, 'thumb_url');

    const inferredClassified = classifySpecDimensions(inferredDims, { skus: inferredSkus });
    assert.equal(inferredClassified.color?.name, '款式');
    assert.equal(inferredClassified.size?.name, '参考分类');
    assert.deepEqual(inferredClassified.unsupported, []);
  });
});

describe('api-payload-builder resolveApiSpecIds', () => {
  it('rejects a non-size 参考分类 before querying or creating any spec', async () => {
    const query = vi.fn();
    await assert.rejects(resolveApiSpecIds({
      catId: 15068,
      skuDimensions: [{ name: '颜色分类', values: ['黑色'] }, { name: '参考分类', values: ['礼盒装', '袋装'] }],
      specModule: makeCat15068SpecModule(),
      querySpecByName: query,
      querySpecNameList: query,
    }), (err) => err.code === 'E_BUSINESS' && err.detail.issue === 'sku_spec_dimension_unmapped'
      && err.detail.dimension_name === '参考分类');
    assert.equal(query.mock.calls.length, 0);
  });

  it('resolves catId=15068 颜色分类 + 尺码 (with cm normalization) directly from specModule without API calls', async () => {
    const querySpecByName = vi.fn();
    const querySpecNameList = vi.fn();

    const resolved = await resolveApiSpecIds({
      catId: 15068,
      skuDimensions: [
        { name: '颜色分类', values: [{ id: '1', text: '黑色' }] },
        { name: '尺码', values: [{ id: '2', text: '90cm' }, { id: '3', text: '110厘米' }] },
      ],
      specModule: makeCat15068SpecModule(),
      querySpecByName,
      querySpecNameList,
    });

    assert.equal(querySpecByName.mock.calls.length, 0);
    assert.equal(querySpecNameList.mock.calls.length, 0);
    assert.equal(resolved.dimensions.length, 2);
    assert.equal(resolved.dimensions[0].parentSpecId, 8640);
    assert.equal(resolved.dimensions[0].role, 'color');
    assert.deepEqual(resolved.dimensions[0].valueMap.get('黑色'), {
      specId: 49751,
      vid: 60465,
      value: '黑色',
      groupId: 3,
      groupName: '黑色系',
      isCustom: 0,
    });

    assert.equal(resolved.dimensions[1].parentSpecId, 1445193069);
    assert.equal(resolved.dimensions[1].merchantName, '参考分类');
    assert.equal(resolved.dimensions[1].role, 'size');
    assert.equal(resolved.dimensions[1].valueMap.get('90').specId, 1445166768);
    assert.equal(resolved.dimensions[1].valueMap.get('110').specId, 1445179317);
  });

  it('rejects duplicate normalized spec values such as 110 and 110cm before building a payload', async () => {
    await assert.rejects(
      resolveApiSpecIds({
        catId: 15068,
        skuDimensions: [
          { name: '颜色分类', values: [{ id: '1', text: '黑色' }] },
          { name: '尺码', values: [{ id: '2', text: '110' }, { id: '3', text: '110cm' }] },
        ],
        specModule: makeCat15068SpecModule(),
      }),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.detail?.issue === 'sku_spec_value_unmapped'
        && err.detail?.reason === 'duplicate_normalized_value',
    );
  });

  it('rejects distinct template IDs that match the same normalized size', async () => {
    await assert.rejects(
      resolveApiSpecIds({
        catId: 15068,
        skuDimensions: [{ name: '尺码', values: ['90cm'] }],
        specModule: {
          properties: [{
            name: '尺码',
            parentSpecId: 1226,
            values: [{ value: '90', specId: 1 }, { value: '90 厘米', specId: 2 }],
          }],
        },
      }),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.detail?.issue === 'sku_spec_value_unmapped'
        && err.detail?.reason === 'ambiguous_spec_module_value',
    );
  });

  it('keeps fail-closed behavior when spec_module 参考分类 contains non-size custom groups instead of apparel size groups', async () => {
    const querySpecNameList = vi.fn(async () => ({ specs: [] }));
    const nonSizeSpecModule = {
      moduleId: 92008,
      properties: [
        makeCat15068SpecModule().properties[0],
        {
          templateModuleId: 92008,
          templatePid: 671072,
          pid: 251,
          refPid: '951',
          name: '参考分类',
          parentSpecId: 1445193069,
          required: true,
          chooseMaxNum: 50,
          values: [
            { vid: 90001, value: '礼盒装', specId: 990001, group: { id: 1, name: '通用' } },
            { vid: 90002, value: '袋装', specId: 990002, group: { id: 1, name: '通用' } },
          ],
        },
      ],
    };

    await assert.rejects(
      resolveApiSpecIds({
        catId: 15068,
        skuDimensions: [
          { name: '颜色分类', values: [{ id: '1', text: '黑色' }] },
          { name: '尺码', values: [{ id: '2', text: '90' }] },
        ],
        specModule: nonSizeSpecModule,
        querySpecNameList,
      }),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.detail?.issue === 'sku_spec_dimension_unmapped'
        && err.detail?.dimension_name === '尺码',
    );
    assert.equal(querySpecNameList.mock.calls.length, 1);
  });

  it('resolves catId=15021 颜色分类 + 参考分类 (90..140) and falls back to querySpecByName only for custom/novel values', async () => {
    const querySpecByName = vi.fn(async ({ cat_id, parent_id, name }) => {
      assert.equal(cat_id, 15021);
      if (parent_id === 8640 && name === '雾霾蓝') return { specId: 31958274901 };
      if (parent_id === 1445193069 && name === '155') return { specId: 1445172542 };
      throw new Error(`unexpected lookup: ${parent_id}:${name}`);
    });

    const resolved = await resolveApiSpecIds({
      catId: 15021,
      skuDimensions: [
        { name: '颜色分类', values: [{ id: '49755', text: '黄色' }, { id: 'custom-1', text: '雾霾蓝' }] },
        {
          name: '参考分类',
          values: [
            { id: '1445166768', text: '90' },
            { id: '1445174379', text: '100' },
            { id: '1445179317', text: '110' },
            { id: '1445167724', text: '120' },
            { id: '1445193071', text: '130' },
            { id: '1445161944', text: '140' },
            { id: 'novel-155', text: '155cm' },
          ],
        },
      ],
      specModule: makeCat15068SpecModule(),
      querySpecByName,
    });

    assert.equal(querySpecByName.mock.calls.length, 2);
    assert.deepEqual(querySpecByName.mock.calls[0][0], { cat_id: 15021, parent_id: 8640, name: '雾霾蓝' });
    assert.deepEqual(querySpecByName.mock.calls[1][0], { cat_id: 15021, parent_id: 1445193069, name: '155' });
    assert.equal(resolved.dimensions[0].valueMap.get('黄色').isCustom, 0);
    assert.deepEqual(resolved.dimensions[0].valueMap.get('雾霾蓝'), {
      specId: 31958274901,
      vid: null,
      value: '雾霾蓝',
      groupId: null,
      groupName: null,
      isCustom: 1,
    });
    assert.deepEqual(resolved.dimensions[1].valueMap.get('155'), {
      specId: 1445172542,
      vid: null,
      value: '155',
      groupId: null,
      groupName: null,
      isCustom: 1,
    });
  });

  it('falls back to querySpecNameList when specModule is absent and fails closed on unmapped dimensions or invalid specIds', async () => {
    const querySpecNameList = vi.fn(async ({ cat_id }) => {
      assert.equal(cat_id, 15068);
      return {
        specs: [
          { id: 27205, label: '颜色' },
          { id: 1226, label: '尺码' },
        ],
      };
    });
    const querySpecByName = vi.fn(async ({ parent_id, name }) => {
      if (parent_id === 27205 && name === '白色') return { specId: 50001 };
      if (parent_id === 1226 && name === 'M') return { specId: 50002 };
      return { specId: null };
    });

    const resolved = await resolveApiSpecIds({
      catId: 15068,
      skuDimensions: [
        { name: '颜色', values: [{ id: '1', text: '白色' }] },
        { name: '尺码', values: [{ id: '2', text: 'M' }] },
      ],
      specModule: null,
      querySpecNameList,
      querySpecByName,
    });
    assert.equal(querySpecNameList.mock.calls.length, 1);
    assert.equal(resolved.dimensions[0].parentSpecId, 27205);
    assert.equal(resolved.dimensions[1].parentSpecId, 1226);

    await assert.rejects(
      resolveApiSpecIds({
        catId: 15068,
        skuDimensions: [{ name: '不存在的规格', values: [{ id: '1', text: 'A' }] }],
        specModule: null,
        querySpecNameList,
        querySpecByName,
      }),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.exitCode === ExitCodes.BUSINESS
        && err.detail?.issue === 'sku_spec_dimension_unmapped',
    );

    await assert.rejects(
      resolveApiSpecIds({
        catId: 15068,
        skuDimensions: [{ name: '颜色', values: [{ id: '1', text: '透明色' }] }],
        specModule: null,
        querySpecNameList,
        querySpecByName,
      }),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.detail?.issue === 'sku_spec_value_unmapped',
    );
  });
});

describe('api-payload-builder buildApiEditPayload & validateDraftEditPayload round-trip', () => {
  it('builds a clean API edit payload that passes validateDraftEditPayload across control_type 0, 1, 18 (with and without %) and spec_module img_url', async () => {
    const specModule = makeCat15068SpecModule();
    const specResolution = await resolveApiSpecIds({
      catId: 15068,
      skuDimensions: [
        { name: '颜色分类', values: [{ id: '49751', text: '黑色' }, { id: '49755', text: '黄色' }] },
        { name: '参考分类', values: [{ id: '1445166768', text: '90' }, { id: '1445174379', text: '100' }] },
      ],
      specModule,
    });

    const propertyPlan = [
      {
        templateModuleId: 92007,
        templatePid: 671051,
        pid: 7,
        refPid: '349',
        name: '面料俗称',
        required: true,
        important: false,
        controlType: 1,
        valueType: 0,
        chooseMaxNum: 1,
        values: [{ vid: 10348, value: '棉' }],
      },
      {
        templateModuleId: 92007,
        templatePid: 671099,
        pid: 88,
        refPid: '',
        name: '货号',
        required: false,
        important: false,
        controlType: 0,
        valueType: 0,
        chooseMaxNum: 1,
        values: [{ vid: null, value: 'KIDS-2026' }],
      },
      {
        templateModuleId: 92007,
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
          { vid: 10571, value: '棉', tableValue: '95' },
          { vid: 12962, value: '氨纶', tableValue: '5' },
        ],
      },
      {
        templateModuleId: 92007,
        templatePid: 671429,
        pid: 17,
        refPid: '3293',
        name: '里料成分',
        required: false,
        important: false,
        controlType: 18,
        valueType: 0,
        chooseMaxNum: 5,
        values: [{ vid: 10571, value: '棉' }],
      },
    ];

    const skuPricing = [
      { sourceSkuId: 's1', specValues: { 颜色分类: '黑色', 参考分类: '90' }, groupPrice: '17.90', singlePrice: '33.40', stock: 10 },
      { sourceSkuId: 's2', specValues: { 颜色分类: '黑色', 参考分类: '100' }, groupPrice: '18.90', singlePrice: '34.40', stock: 0 },
      { sourceSkuId: 's3', specValues: { 颜色分类: '黄色', 参考分类: '90' }, groupPrice: '17.90', singlePrice: '33.40', stock: 5 },
      { sourceSkuId: 's4', specValues: { 颜色分类: '黄色', 参考分类: '100' }, groupPrice: '18.90', singlePrice: '34.40', stock: 8 },
    ];
    const uploadedSkuPreviewPlan = [
      { merchantColor: '黑色', uploadedImageUrl: 'https://img.pddpic.com/black-preview.jpg', width: 800, height: 800 },
      { merchantColor: '黄色', uploadedImageUrl: 'https://img.pddpic.com/yellow-preview.jpg', width: 800, height: 800 },
    ];
    const uploadedCarousel = [
      { url: 'https://img.pddpic.com/carousel-1.jpg', width: 800, height: 800 },
      { url: 'https://img.pddpic.com/carousel-2.jpg', width: 800, height: 800 },
    ];

    const payload = buildApiEditPayload({
      draft: {
        goodsId: '1042058493807',
        goodsCommitId: '208700604622',
        catId: 15068,
        catIds: [14966, 14994, 15068, 0],
        cats: ['童装/婴儿装/亲子装', '套装', '套装', null],
      },
      source: { goodsName: '纯棉儿童短袖套装夏季款', catID: 15068 },
      pricingPlan: { marketPrice: '50.00', skuPricing },
      fullCountDiscountRate: 0.95,
      costTemplateId: 545736332677433,
      propertyPlan,
      template: { propertysTid: 63525, specModule },
      specResolution,
      uploadedCarousel,
      uploadedSkuPreviewPlan,
    });

    assert.equal(payload.market_price, 5000);
    assert.equal(payload.market_price_in_yuan, '50.00');
    assert.equal(payload.skus[0].multi_price, 1790);
    assert.equal(payload.skus[0].multi_price_in_yuan, '17.90');
    assert.equal(payload.skus[0].price, 3340);
    assert.equal(payload.skus[0].price_in_yuan, '33.40');
    assert.equal(payload.skus[1].quantity_delta, 0);
    assert.equal(payload.skus[1].quantity, 0);
    assert.equal(payload.size_spec_id, null);
    assert.equal(Object.hasOwn(payload, 'size_parent_spec_id'), false);
    assert.equal(payload.is_size_spec_sync_detail, 0);

    const payloadWithDisabledSizeSpec = buildApiEditPayload({
      draft: {
        goodsId: '1042058493807',
        goodsCommitId: '208700604622',
        catId: 15068,
        catIds: [14966, 14994, 15068, 0],
        cats: ['童装/婴儿装/亲子装', '套装', '套装', null],
      },
      source: { goodsName: '纯棉儿童短袖套装夏季款', catID: 15068 },
      pricingPlan: { marketPrice: '50.00', skuPricing },
      fullCountDiscountRate: 0.95,
      costTemplateId: 545736332677433,
      propertyPlan,
      template: { propertysTid: 63525, specModule },
      specResolution,
      uploadedCarousel,
      uploadedSkuPreviewPlan,
      sizeSpec: { sizeSpecId: 363859086, sizeParentSpecId: 1445193069 },
    });
    assert.equal(payloadWithDisabledSizeSpec.size_spec_id, 363859086);
    assert.equal(payloadWithDisabledSizeSpec.size_parent_spec_id, 1445193069);
    assert.equal(payloadWithDisabledSizeSpec.is_size_change_casually, 0);
    assert.equal(payloadWithDisabledSizeSpec.is_size_spec_sync_detail, 0);
    assert.equal(payload.groups.community_group_buying, 0);
    assert.equal(payload.two_pieces_discount, 95);
    assert.equal(payload.propertys_tid, 63525);
    assert.equal(Object.hasOwn(payload, 'validate_message'), false);
    assert.equal(Object.hasOwn(payload, 'validate_message_v2'), false);
    assert.equal(Object.hasOwn(payload, 'crawlerInfo'), false);

    const specColorEntries = payload.goods_properties.filter((p) => p.template_pid === 671071);
    assert.equal(specColorEntries.length, 2);
    assert.equal(specColorEntries.find((p) => p.value === '黑色').img_url, 'https://img.pddpic.com/black-preview.jpg');
    assert.equal(specColorEntries.find((p) => p.value === '黄色').img_url, 'https://img.pddpic.com/yellow-preview.jpg');
    const specSizeEntries = payload.goods_properties.filter((p) => p.template_pid === 671072);
    assert.equal(specSizeEntries.length, 2);
    assert.ok(specSizeEntries.every((p) => p.img_url === ''));

    const validation = validateDraftEditPayload(payload, {
      expectedCostTemplateId: 545736332677433,
      expectedFullCountDiscountRate: 0.95,
      expectedPropertyPlan: propertyPlan,
      expectedSkuPricing: skuPricing,
      expectedSkuPreviewPlan: uploadedSkuPreviewPlan,
    });
    assert.equal(validation.ok, true, JSON.stringify(validation.issues));
    assert.deepEqual(validation.issues, []);
    assert.equal(validation.summary.sku_count, 4);
    assert.equal(validation.summary.sku_thumb_count, 4);
    assert.equal(validation.summary.goods_property_matched_value_count, 5);
  });

  it('supports thumbUrl-inferred non-standard color dimensions (款式 + 参考分类) and single-SKU empty dimensions end-to-end', async () => {
    const skuDimensions = [
      { name: '款式', values: [{ id: '1', text: '小熊款' }, { id: '2', text: '小兔款' }] },
      { name: '参考分类', values: [{ id: '90', text: '90' }, { id: '100', text: '100' }] },
    ];
    const sourceSkus = [
      { sourceSkuId: 's1', specValues: { 款式: '小熊款', 参考分类: '90' }, thumbUrl: 'https://src/bear.jpg' },
      { sourceSkuId: 's2', specValues: { 款式: '小熊款', 参考分类: '100' }, thumbUrl: 'https://src/bear.jpg' },
      { sourceSkuId: 's3', specValues: { 款式: '小兔款', 参考分类: '90' }, thumbUrl: 'https://src/rabbit.jpg' },
      { sourceSkuId: 's4', specValues: { 款式: '小兔款', 参考分类: '100' }, thumbUrl: 'https://src/rabbit.jpg' },
    ];
    const querySpecByName = vi.fn(async ({ name }) => ({
      specId: name === '小熊款' ? 80001 : 80002,
    }));

    const specResolution = await resolveApiSpecIds({
      catId: 15021,
      skuDimensions,
      skus: sourceSkus,
      specModule: makeCat15068SpecModule(),
      querySpecByName,
    });
    assert.equal(specResolution.dimensions[0].role, 'color');
    assert.equal(specResolution.dimensions[0].parentSpecId, 8640);
    assert.equal(specResolution.dimensions[1].role, 'size');

    const skuPricing = sourceSkus.map((sku) => ({
      sourceSkuId: sku.sourceSkuId,
      specValues: sku.specValues,
      groupPrice: '29.90',
      singlePrice: '39.90',
      stock: 12,
    }));
    const uploadedSkuPreviewPlan = [
      { merchantColor: '小熊款', uploadedImageUrl: 'https://img.pddpic.com/bear-up.jpg' },
      { merchantColor: '小兔款', uploadedImageUrl: 'https://img.pddpic.com/rabbit-up.jpg' },
    ];

    const payload = buildApiEditPayload({
      draft: { goodsId: 2001, goodsCommitId: '3001', catId: 15021 },
      source: { goodsName: '卡通儿童家居服套装', catID: 15021, skuDimensions, skus: sourceSkus },
      pricingPlan: { marketPrice: '59.00', skuPricing },
      costTemplateId: 545736332677433,
      propertyPlan: [],
      template: { propertysTid: 63525 },
      specResolution,
      uploadedCarousel: [{ url: 'https://img.pddpic.com/c1.jpg' }],
      uploadedSkuPreviewPlan,
    });
    const checked = validateDraftEditPayload(payload, {
      expectedCostTemplateId: 545736332677433,
      expectedSkuPricing: skuPricing,
      expectedSkuPreviewPlan: uploadedSkuPreviewPlan,
    });
    assert.equal(checked.ok, true, JSON.stringify(checked.issues));
    assert.equal(payload.skus[0].spec[0].is_custom, 1);

    const singleResolution = await resolveApiSpecIds({ catId: 15068, skuDimensions: [] });
    const singlePricing = [{ sourceSkuId: 'only-1', specValues: {}, groupPrice: '19.90', singlePrice: '29.90', stock: 3 }];
    const singlePayload = buildApiEditPayload({
      draft: { goodsId: 2002, goodsCommitId: '3002', catId: 15068 },
      source: { goodsName: '单规格儿童套装', catID: 15068 },
      pricingPlan: { marketPrice: '49.00', skuPricing: singlePricing },
      costTemplateId: 545736332677433,
      propertyPlan: [],
      template: { propertysTid: 63525 },
      specResolution: singleResolution,
      uploadedCarousel: [{ url: 'https://img.pddpic.com/c1.jpg' }],
      uploadedSkuPreviewPlan: [],
    });
    const singleChecked = validateDraftEditPayload(singlePayload, {
      expectedCostTemplateId: 545736332677433,
      expectedSkuPricing: singlePricing,
    });
    assert.equal(singleChecked.ok, true, JSON.stringify(singleChecked.issues));
    assert.deepEqual(singlePayload.skus[0].spec, []);
  });

  it('rejects duplicate outbound spec ID combinations before saving the draft', async () => {
    const specModule = makeCat15068SpecModule();
    const specResolution = await resolveApiSpecIds({
      catId: 15068,
      skuDimensions: [
        { name: '颜色分类', values: [{ id: '49751', text: '黑色' }] },
        { name: '参考分类', values: [{ id: '1445166768', text: '90' }] },
      ],
      specModule,
    });
    const skuPricing = [
      { sourceSkuId: 's1', specValues: { 颜色分类: '黑色', 参考分类: '90' }, groupPrice: '17.90', singlePrice: '33.40', stock: 10 },
      { sourceSkuId: 's2', specValues: { 颜色分类: '黑色', 参考分类: '90' }, groupPrice: '18.90', singlePrice: '34.40', stock: 0 },
    ];
    assert.throws(
      () => buildApiEditPayload({
        draft: { goodsId: '1', goodsCommitId: '2', catId: 15068 },
        source: { goodsName: '重复规格测试', catID: 15068 },
        pricingPlan: { marketPrice: '50.00', skuPricing },
        costTemplateId: 3001,
        propertyPlan: [],
        template: { propertysTid: 63525, specModule },
        specResolution,
        uploadedCarousel: [{ url: 'https://img.pddpic.com/c1.jpg' }],
        uploadedSkuPreviewPlan: [],
      }),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.detail?.issue === 'sku_combination_duplicate',
    );
  });

  it('fails closed without leaking image URLs when preview mapping is incomplete', async () => {
    const specResolution = await resolveApiSpecIds({
      catId: 15068,
      skuDimensions: [{ name: '颜色分类', values: [{ id: '49751', text: '黑色' }, { id: '49755', text: '黄色' }] }],
      specModule: makeCat15068SpecModule(),
    });

    let caught;
    try {
      buildApiEditPayload({
        draft: { goodsId: 1001, goodsCommitId: '2001', catId: 15068 },
        source: { goodsName: '测试商品', catID: 15068 },
        pricingPlan: {
          marketPrice: '50.00',
          skuPricing: [
            { sourceSkuId: 's1', specValues: { 颜色分类: '黑色' }, groupPrice: '17.90', singlePrice: '33.40', stock: 10 },
            { sourceSkuId: 's2', specValues: { 颜色分类: '黄色' }, groupPrice: '17.90', singlePrice: '33.40', stock: 10 },
          ],
        },
        costTemplateId: 3001,
        propertyPlan: [],
        template: { propertysTid: 63525 },
        specResolution,
        uploadedCarousel: [{ url: 'https://img.pddpic.com/secret-carousel.jpg?token=SECRET_CAROUSEL' }],
        uploadedSkuPreviewPlan: [
          { merchantColor: '黑色', uploadedImageUrl: 'https://img.pddpic.com/secret-black.jpg?token=SECRET_BLACK' },
        ],
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof PddCliError);
    assert.equal(caught.code, 'E_BUSINESS');
    assert.equal(caught.detail?.issue, 'sku_thumb_url_missing');
    const serialized = JSON.stringify({ message: caught.message, detail: caught.detail });
    assert.equal(serialized.includes('SECRET_CAROUSEL'), false);
    assert.equal(serialized.includes('SECRET_BLACK'), false);
    assert.equal(serialized.includes('https://'), false);
  });
});

describe('api-payload-builder buildDecorationFloorList', () => {
  it('builds one single-image decoration floor per detail image and returns [] for empty input', () => {
    assert.deepEqual(buildDecorationFloorList([]), []);
    assert.deepEqual(
      buildDecorationFloorList([
        { url: 'https://img.pddpic.com/d1.jpg', width: 750, height: 1200 },
        { url: 'https://img.pddpic.com/d2.jpg' },
      ]),
      [
        {
          type: 'image',
          content_list: [
            { img_url: 'https://img.pddpic.com/d1.jpg', file_id: null, height: 1200, width: 750 },
          ],
        },
        {
          type: 'image',
          content_list: [
            { img_url: 'https://img.pddpic.com/d2.jpg', file_id: null, height: 0, width: 0 },
          ],
        },
      ],
    );
  });
});

describe('api-dynamic-properties readApiDynamicPropertyTemplate', () => {
  const baseTemplate = {
    ok: true,
    issues: [],
    propertysTid: 63525,
    properties: [
      {
        templateModuleId: 92007,
        templatePid: 671051,
        pid: 7,
        refPid: '349',
        name: '面料俗称',
        required: true,
        important: false,
        controlType: 1,
        valueType: 0,
        chooseMaxNum: 1,
        values: [{ vid: 10348, value: '棉' }],
      },
    ],
  };

  it('encodes property_list (including control_type=18 table_info_dto), merges newly revealed properties, and converges', async () => {
    const currentPlan = {
      plan: [
        {
          templateModuleId: 92007,
          templatePid: 671051,
          pid: 7,
          refPid: '349',
          controlType: 1,
          values: [{ vid: 10348, value: '棉' }],
        },
        {
          templateModuleId: 92007,
          templatePid: 671428,
          pid: 16,
          refPid: '3292',
          controlType: 18,
          values: [{ vid: 10571, value: '棉', tableValue: '100' }],
        },
      ],
    };

    assert.deepEqual(encodeTemplateQueryPropertyList(currentPlan), [
      { ref_pid: 349, vid: 10348, value: '棉', p_unit: '', table_info_dto: null },
      {
        ref_pid: 3292,
        vid: 10571,
        value: '棉',
        p_unit: '',
        table_info_dto: { table_value_list: [{ value: '100', unit: '%' }] },
      },
    ]);

    const fetchTemplateWithProperty = vi.fn(async (req) => {
      assert.equal(req.cat_id, 15068);
      assert.equal(req.goods_type, 1);
      assert.equal(req.second_hand, 0);
      assert.equal(req.property_list.length, 2);
      return {
        success: true,
        error_code: 0,
        result: {
          id: 63525,
          modules: [
            {
              id: 92007,
              propertys: [
                {
                  id: 671051,
                  pid: 7,
                  ref_pid: 349,
                  name_alias: '面料俗称',
                  required: true,
                  is_important: false,
                  control_type: 1,
                  value_type: 0,
                  choose_max_num: 1,
                  values: [{ vid: 10348, value: '棉' }],
                },
                {
                  id: 671428,
                  pid: 16,
                  ref_pid: 3292,
                  name_alias: '材质成分',
                  required: true,
                  is_important: false,
                  control_type: 18,
                  value_type: 0,
                  choose_max_num: 7,
                  values: [{ vid: 10571, value: '棉' }],
                },
              ],
            },
          ],
        },
      };
    });

    const merged = await readApiDynamicPropertyTemplate({
      catId: 15068,
      currentTemplate: baseTemplate,
      currentPlan,
      fetchTemplateWithProperty,
    });
    assert.equal(merged.ok, true);
    assert.deepEqual(merged.properties.map((p) => p.name), ['面料俗称', '材质成分']);
    assert.equal(merged.diagnostics.added_count, 1);

    const converged = await readApiDynamicPropertyTemplate({
      catId: 15068,
      currentTemplate: merged,
      currentPlan,
      fetchTemplateWithProperty,
    });
    assert.equal(converged.ok, true);
    assert.equal(converged.diagnostics.added_count, 0);
  });

  it('fails closed with dynamic_property_template_invalid on schema drift, template ID mismatch, invalid response, or request error', async () => {
    const drifted = await readApiDynamicPropertyTemplate({
      catId: 15068,
      currentTemplate: baseTemplate,
      currentPlan: { plan: [] },
      fetchTemplateWithProperty: async () => ({
        ok: true,
        propertysTid: 63525,
        properties: [
          {
            ...baseTemplate.properties[0],
            required: false,
          },
        ],
      }),
    });
    assert.equal(drifted.ok, false);
    assert.deepEqual(drifted.issues, ['dynamic_property_template_invalid']);
    assert.equal(drifted.diagnostics.reason, 'property_schema_drift');

    const malformed = await readApiDynamicPropertyTemplate({
      catId: 15068,
      currentTemplate: baseTemplate,
      currentPlan: { plan: [] },
      fetchTemplateWithProperty: async () => ({ success: false, result: null }),
    });
    assert.equal(malformed.ok, false);
    assert.deepEqual(malformed.issues, ['dynamic_property_template_invalid']);
    assert.equal(malformed.diagnostics.reason, 'response_invalid');

    const mismatchId = await readApiDynamicPropertyTemplate({
      catId: 15068,
      currentTemplate: baseTemplate,
      currentPlan: { plan: [] },
      fetchTemplateWithProperty: async () => ({
        ok: true,
        propertysTid: 99999,
        properties: baseTemplate.properties,
      }),
    });
    assert.equal(mismatchId.ok, false);
    assert.deepEqual(mismatchId.issues, ['dynamic_property_template_invalid']);
    assert.equal(mismatchId.diagnostics.reason, 'template_id_mismatch');

    for (const error of [
      new PddCliError({ code: 'E_RATE_LIMIT', exitCode: ExitCodes.RATE_LIMIT, message: 'rate limited' }),
      new PddCliError({ code: 'E_AUTH_EXPIRED', exitCode: ExitCodes.AUTH, message: 'expired' }),
      new PddCliError({ code: 'E_TIMEOUT', exitCode: ExitCodes.NETWORK, message: 'timeout' }),
      new DOMException('cancelled', 'AbortError'),
    ]) {
      await assert.rejects(readApiDynamicPropertyTemplate({
        catId: 15068,
        currentTemplate: baseTemplate,
        fetchTemplateWithProperty: async () => { throw error; },
      }), (err) => err === error);
    }

    const failedReq = await readApiDynamicPropertyTemplate({
      catId: 15068,
      currentTemplate: baseTemplate,
      currentPlan: { plan: [] },
      fetchTemplateWithProperty: async () => { throw new Error('network error'); },
    });
    assert.equal(failedReq.ok, false);
    assert.equal(failedReq.diagnostics.reason, 'request_failed');
  });
});
