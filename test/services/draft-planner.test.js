import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
import {
  buildPricingPlan,
  buildMediaComparisonKey,
  validatePricingPlan,
  validateFullCountDiscountRate,
  planPreDraftPublish,
  normalizeGoodsPropertyTemplate,
  buildInitialPropertyPlan,
  propertyMappingError,
  mergeDynamicPropertyTemplate,
  reconcileDynamicTemplate,
  convergeDynamicProperties,
} from '../../src/services/goods-publish/draft-planner.js';
import { makeNormalizedCachedSource, makeRawPublishProperty } from '../helpers/goods-publish.js';

const makeValidSource = (overrides = {}) => makeNormalizedCachedSource({ goodsName: 'Pure Cotton Tee', ...overrides });

describe('draft-planner (pre-draft planning)', () => {
  describe('buildPricingPlan & validatePricingPlan', () => {
    it.each([
      {
        label: 'explicit integer cents without markup including stock=0',
        source: makeValidSource(),
        expectedMarketPrice: '59.00',
        expectedSkus: [
          { sourceSkuId: 'sku-w', groupPrice: '14.70', singlePrice: '25.80', stock: 10 },
          { sourceSkuId: 'sku-b', groupPrice: '16.00', singlePrice: '28.00', stock: 0 },
        ],
      },
      {
        label: 'raw yuan strings and integers converted to exact cents without markup',
        source: makeValidSource({
          sourceReferencePriceCents: undefined,
          linePrice: '59.9',
          skus: [
            {
              sourceSkuId: 'sku-w',
              specValues: { 颜色: '白色' },
              groupPrice: 15,
              normalPrice: '25.8',
              stock: 2,
              thumbUrl: 'https://img.pddpic.com/white.jpg',
            },
            {
              sourceSkuId: 'sku-b',
              specValues: { 颜色: '黑色' },
              groupPrice: '19.99',
              normalPrice: 30,
              stock: 0,
              thumbUrl: 'https://img.pddpic.com/black.jpg',
            },
          ],
        }),
        expectedMarketPrice: '59.90',
        expectedSkus: [
          { sourceSkuId: 'sku-w', groupPrice: '15.00', singlePrice: '25.80', stock: 2 },
          { sourceSkuId: 'sku-b', groupPrice: '19.99', singlePrice: '30.00', stock: 0 },
        ],
      },
      {
        label: 'single-SKU with empty specValues and reference price 1 cent above single price',
        source: makeValidSource({
          sourceReferencePriceCents: 2001,
          skuDimensions: [],
          skus: [
            {
              sourceSkuId: 'sku-only',
              specValues: {},
              sourcePriceCents: 1000,
              sourceNormalPriceCents: 2000,
              stock: 0,
              thumbUrl: 'https://img.pddpic.com/only.jpg',
            },
          ],
        }),
        expectedMarketPrice: '20.01',
        expectedSkus: [
          { sourceSkuId: 'sku-only', groupPrice: '10.00', singlePrice: '20.00', stock: 0 },
        ],
      },
    ])('builds and validates valid plan for $label', ({ source, expectedMarketPrice, expectedSkus }) => {
      const plan = buildPricingPlan(source);
      assert.equal(plan.marketPrice, expectedMarketPrice);
      assert.deepEqual(
        plan.skuPricing.map(({ sourceSkuId, groupPrice, singlePrice, stock }) => ({
          sourceSkuId,
          groupPrice,
          singlePrice,
          stock,
        })),
        expectedSkus,
      );
      assert.deepEqual(plan.warnings, []);
      const validation = validatePricingPlan(plan);
      assert.equal(validation.ok, true);
      assert.deepEqual(validation.errors, []);
    });

    it.each([
      ['reference price equal to max singlePrice', { patchPlan: { marketPrice: '28.00' } }, 'greater than max singlePrice'],
      ['reference price below max singlePrice', { patchPlan: { marketPrice: '27.99' } }, 'greater than max singlePrice'],
      ['reference price zero', { patchPlan: { marketPrice: '0.00' } }, 'must be positive'],
      ['groupPrice above singlePrice on SKU', { patchSource: { skus: [{ sourceSkuId: 'sku-bad', specValues: { 颜色: '白色' }, sourcePriceCents: 2600, sourceNormalPriceCents: 2500, stock: 1 }] } }, 'groupPrice > singlePrice'],
      ['negative stock', { patchSource: { skus: [{ sourceSkuId: 'sku-bad', specValues: { 颜色: '白色' }, sourcePriceCents: 1470, sourceNormalPriceCents: 2580, stock: -1 }] } }, 'stock missing'],
      ['duplicate multi-SKU specification combinations', { patchSource: { skus: [{ sourceSkuId: 'sku-1', specValues: { 颜色: '白色' }, sourcePriceCents: 1470, sourceNormalPriceCents: 2580, stock: 1 }, { sourceSkuId: 'sku-2', specValues: { 颜色: '白色' }, sourcePriceCents: 1470, sourceNormalPriceCents: 2580, stock: 2 }] } }, 'specification duplicate'],
      ['twoPiecesDiscount below 0.50', { constraints: { twoPiecesDiscount: 0.49 } }, 'twoPiecesDiscount'],
      ['twoPiecesDiscount above 0.99', { constraints: { twoPiecesDiscount: 1.0 } }, 'twoPiecesDiscount'],
      ['twoPiecesDiscount with non-0.01 step', { constraints: { twoPiecesDiscount: 0.885 } }, 'twoPiecesDiscount'],
    ])('rejects invalid pricing plan for %s', (_label, { patchPlan, patchSource, constraints }, expectedFragment) => {
      const source = patchSource ? makeValidSource(patchSource) : makeValidSource();
      const plan = { ...buildPricingPlan(source), ...(patchPlan ?? {}) };
      const validation = validatePricingPlan(plan, constraints);
      assert.equal(validation.ok, false);
      assert.ok(validation.errors.some((err) => err.includes(expectedFragment)), JSON.stringify(validation.errors));
    });

    it('accepts boundary twoPiecesDiscount values 0.50, 0.88, and 0.99 in validatePricingPlan and validateFullCountDiscountRate', () => {
      const plan = buildPricingPlan(makeValidSource());
      for (const [rate, payloadValue, displayValue] of [[0.5, 50, '5.0'], [0.88, 88, '8.8'], [0.99, 99, '9.9']]) {
        const validated = validatePricingPlan(plan, { twoPiecesDiscount: rate });
        assert.equal(validated.ok, true);
        assert.deepEqual(validateFullCountDiscountRate(rate), { rate, displayValue, payloadValue });
      }
    });

    it.each([0.49, 1, 1.01, 0.885, '', null, undefined, 'bad', Number.NaN, true])(
      'rejects invalid fullCountDiscountRate %j with E_CONFIG_INVALID without leaking raw value',
      (badRate) => {
        assert.throws(
          () => validateFullCountDiscountRate(badRate),
          (err) => err instanceof PddCliError
            && err.code === 'E_CONFIG_INVALID'
            && err.exitCode === ExitCodes.GENERAL
            && err.detail?.field === 'fullCountDiscountRate'
            && !Object.hasOwn(err.detail ?? {}, 'value'),
        );
      },
    );
  });

  describe('planPreDraftPublish', () => {
    it('fails before draft creation when structured properties, SKU preview images, pricing, or fullCountDiscountRate are invalid', () => {
      assert.throws(
        () => planPreDraftPublish(makeValidSource({ goodsProperties: [] })),
        (err) => err instanceof PddCliError && err.code === 'E_BUSINESS' && err.detail?.issues?.includes('source_properties_missing'),
      );

      assert.throws(
        () => planPreDraftPublish(makeValidSource({
          skus: makeValidSource().skus.map((sku) => ({ ...sku, thumbUrl: 'https://img.pddpic.com/same.jpg' })),
        })),
        (err) => err instanceof PddCliError
          && err.code === 'E_BUSINESS'
          && err.detail?.issues?.includes('sku_preview_mapping_ambiguous')
          && !JSON.stringify(err.detail).includes('same.jpg'),
      );

      assert.throws(
        () => planPreDraftPublish(makeValidSource({ sourceReferencePriceCents: 2800 })),
        (err) => err instanceof PddCliError && err.code === 'E_BUSINESS' && err.detail?.issues?.includes('pricing_plan_invalid'),
      );

      assert.throws(
        () => planPreDraftPublish(makeValidSource(), { fullCountDiscountRate: 0.45 }),
        (err) => err instanceof PddCliError && err.code === 'E_CONFIG_INVALID',
      );
    });

    it('normalizes media comparison keys without stripping .jpeg.a.jpeg and blocks reversed media lists without URL leaks', () => {
      assert.equal(
        buildMediaComparisonKey('https://img.pddpic.com/path/hero.jpeg.a.jpeg?imageView2/2/w/800&tok=SECRET#frag'),
        'https://img.pddpic.com/path/hero.jpeg.a.jpeg',
      );
      assert.notEqual(
        buildMediaComparisonKey('https://img.pddpic.com/path/hero.jpeg.a.jpeg'),
        buildMediaComparisonKey('https://img.pddpic.com/path/hero.jpeg'),
      );

      const source = makeValidSource({
        carousel: [
          'https://img.pddpic.com/a.jpeg.a.jpeg?imageView2/2/w/800&tok=SECRET_A',
          'https://img.pddpic.com/b.jpeg.a.jpeg?tok=SECRET_B',
        ],
        detailImgs: [
          'https://img.pddpic.com/b.jpeg.a.jpeg?imageMogr2/thumbnail/750x',
          'https://img.pddpic.com/a.jpeg.a.jpeg?imageView2/2/w/750',
        ],
      });
      const snapshotCarousel = [...source.carousel];
      const snapshotDetail = [...source.detailImgs];

      assert.throws(
        () => planPreDraftPublish(source),
        (err) => err instanceof PddCliError
          && err.code === 'E_BUSINESS'
          && err.exitCode === ExitCodes.BUSINESS
          && err.detail?.issue === 'source_media_lists_reversed'
          && err.detail?.carousel_count === 2
          && err.detail?.detail_count === 2
          && !JSON.stringify({ message: err.message, hint: err.hint, detail: err.detail }).includes('SECRET_A')
          && !JSON.stringify({ message: err.message, hint: err.hint, detail: err.detail }).includes('pddpic.com'),
      );
      assert.deepEqual(source.carousel, snapshotCarousel);
      assert.deepEqual(source.detailImgs, snapshotDetail);

      // Distinct .jpeg.a.jpeg vs .jpeg paths are not treated as reversed or overlapping
      const distinct = planPreDraftPublish(makeValidSource({
        carousel: ['https://img.pddpic.com/a.jpeg.a.jpeg', 'https://img.pddpic.com/b.jpeg.a.jpeg'],
        detailImgs: ['https://img.pddpic.com/b.jpeg', 'https://img.pddpic.com/a.jpeg'],
      }));
      assert.deepEqual(distinct.mediaWarnings, []);

      // Single-item identical and duplicate-single lists emit warning without reverse block
      const singleIdentical = planPreDraftPublish(makeValidSource({
        carousel: ['https://img.pddpic.com/only.jpeg?w=800'],
        detailImgs: ['https://img.pddpic.com/only.jpeg?w=750'],
      }));
      assert.deepEqual(singleIdentical.mediaWarnings, ['source_media_lists_overlapping']);

      const dupSingle = planPreDraftPublish(makeValidSource({
        carousel: ['https://img.pddpic.com/only.jpeg', 'https://img.pddpic.com/only.jpeg'],
        detailImgs: ['https://img.pddpic.com/only.jpeg', 'https://img.pddpic.com/only.jpeg'],
      }));
      assert.deepEqual(dupSingle.mediaWarnings, ['source_media_lists_overlapping']);

      // Non-reversed full identical multi-image set emits overlap warning
      const sameOrder = planPreDraftPublish(makeValidSource({
        carousel: ['https://img.pddpic.com/1.jpeg', 'https://img.pddpic.com/2.jpeg'],
        detailImgs: ['https://img.pddpic.com/1.jpeg', 'https://img.pddpic.com/2.jpeg'],
      }));
      assert.deepEqual(sameOrder.mediaWarnings, ['source_media_lists_overlapping']);

      // Normal single hero reuse across 5 carousel and 6 detail images emits no warning
      const normalReuse = planPreDraftPublish(makeValidSource({
        carousel: [1, 2, 3, 4, 5].map((n) => `https://img.pddpic.com/c-${n}.jpeg`),
        detailImgs: ['https://img.pddpic.com/c-1.jpeg', ...[2, 3, 4, 5, 6].map((n) => `https://img.pddpic.com/d-${n}.jpeg`)],
      }));
      assert.deepEqual(normalReuse.mediaWarnings, []);
    });
  });
});

function makeRawProp(id, pid, refPid, name, valueTexts, { omitValues = false, ...opts } = {}) {
  const raw = makeRawPublishProperty(id, pid, refPid, name, omitValues ? undefined : valueTexts, opts);
  if (omitValues) delete raw.values;
  return raw;
}

function makeTemplate(properties, { id = 9001, moduleId = 8001 } = {}) {
  return { id, modules: [{ id: moduleId, propertys: properties }] };
}

describe('draft-planner (post-draft property planning & dynamic convergence)', () => {
  describe('normalizeGoodsPropertyTemplate', () => {
    it('unwraps both direct templates and live success envelopes using root id as propertysTid', () => {
      const raw = makeTemplate([makeRawProp(1001, 2001, '101', '重要 面料俗称', ['棉'])], { id: 9123, moduleId: 8001 });
      const direct = normalizeGoodsPropertyTemplate(raw);
      assert.equal(direct.ok, true);
      assert.equal(direct.propertysTid, 9123);
      assert.equal(direct.properties[0].name, '面料俗称');

      const enveloped = normalizeGoodsPropertyTemplate({
        success: true,
        error_code: 1000000,
        result: raw,
      });
      assert.equal(enveloped.ok, true);
      assert.equal(enveloped.propertysTid, 9123);
    });

    it('allows control_type=0 free-input without candidates while rejecting enumerated control_type=1 without candidates or failed envelopes', () => {
      const freeInput = normalizeGoodsPropertyTemplate(makeTemplate([
        makeRawProp(1001, 2001, '', '货号', [], { controlType: 0, omitValues: true }),
      ]));
      assert.equal(freeInput.ok, true);
      assert.equal(freeInput.properties[0].controlType, 0);
      assert.deepEqual(freeInput.properties[0].values, []);

      for (const bad of [
        null,
        { success: false, error_code: 40001, result: makeTemplate([makeRawProp(1001, 2001, '', 'A', ['1'])]) },
        makeTemplate([makeRawProp(1001, 2001, '', 'A', [], { controlType: 1, omitValues: true })]),
        { id: 1, modules: [] },
      ]) {
        const res = normalizeGoodsPropertyTemplate(bad);
        assert.equal(res.ok, false);
        assert.deepEqual(res.issues, ['property_template_invalid']);
      }
    });
  });

  describe('buildInitialPropertyPlan', () => {
    it('matches by unique refPid, exact normalized name (NFKC + Unicode dashes), collapses identical slash values, and maps free-input properties', () => {
      const template = makeTemplate([
        makeRawProp(1001, 2001, '101', '面料俗称', ['棉']),
        makeRawProp(1002, 2002, '', '尺码\u2014规格', ['均码—标准']),
        makeRawProp(1003, 2003, '', '货号', [], { required: false, controlType: 0, omitValues: true }),
      ]);
      const sourceProperties = [
        { name: '未知来源名', values: ['棉/棉'], refPid: '101' },
        { name: '尺码-规格', values: ['均码‐标准'] },
        { name: '货号', values: ['TEE-2026'] },
      ];

      const result = buildInitialPropertyPlan(sourceProperties, template);
      assert.equal(result.ok, true);
      assert.equal(result.propertysTid, 9001);
      assert.equal(result.skippedCount, 0);
      assert.deepEqual(result.warnings, []);
      assert.deepEqual(
        result.plan.map((item) => ({ name: item.name, values: item.values })),
        [
          { name: '面料俗称', values: [{ vid: 10011, value: '棉' }] },
          { name: '尺码-规格', values: [{ vid: 10021, value: '均码-标准' }] },
          { name: '货号', values: [{ vid: null, value: 'TEE-2026' }] },
        ],
      );
    });

    it('supports 面料/材质 one-to-many alias with single-target initial mapping and keeps non-identical slash values uncollapsed', () => {
      const template = makeTemplate([
        makeRawProp(1001, 2001, '', '面料俗称', ['棉', '棉/涤纶']),
      ]);
      const identicalAlias = buildInitialPropertyPlan([{ name: '面料/材质', values: ['棉/棉'] }], template);
      assert.equal(identicalAlias.ok, true);
      assert.equal(identicalAlias.plan.length, 1);
      assert.equal(identicalAlias.plan[0].name, '面料俗称');

      const mixedSlash = buildInitialPropertyPlan([{ name: '面料/材质', values: ['棉/涤纶'] }], template);
      assert.equal(mixedSlash.ok, true);
      assert.deepEqual(mixedSlash.plan[0].values, [{ vid: 10012, value: '棉/涤纶' }]);
    });

    it('maps 面料/材质 to both 面料俗称 and control_type=18 材质成分 with exact-first and two-segment split fallback', () => {
      const template = makeTemplate([
        makeRawProp(1001, 2001, '101', '面料俗称', ['棉', '法兰绒'], { required: true }),
        makeRawProp(1002, 2002, '3292', '材质成分', ['棉', '涤纶（聚酯纤维）', '氨纶'], {
          required: true,
          controlType: 18,
          chooseMaxNum: 7,
        }),
      ]);

      const cotton = buildInitialPropertyPlan([{ name: '面料/材质', values: ['棉/棉'] }], template);
      assert.equal(cotton.ok, true);
      assert.deepEqual(
        cotton.plan.map((item) => ({ name: item.name, controlType: item.controlType, values: item.values })),
        [
          { name: '面料俗称', controlType: 1, values: [{ vid: 10011, value: '棉' }] },
          { name: '材质成分', controlType: 18, values: [{ vid: 10021, value: '棉' }] },
        ],
      );

      const flannel = buildInitialPropertyPlan(
        [{ name: '面料/材质', values: ['法兰绒/涤纶（聚酯纤维）'] }],
        template,
      );
      assert.equal(flannel.ok, true);
      assert.deepEqual(
        flannel.plan.map((item) => ({ name: item.name, values: item.values })),
        [
          { name: '面料俗称', values: [{ vid: 10012, value: '法兰绒' }] },
          { name: '材质成分', values: [{ vid: 10022, value: '涤纶(聚酯纤维)' }] },
        ],
      );

      const directWithPct = buildInitialPropertyPlan([
        { name: '面料/材质', values: ['棉/棉'] },
        { name: '材质成分', values: ['棉 95.5%', '氨纶 4.5%'] },
      ], template);
      assert.equal(directWithPct.ok, true);
      assert.deepEqual(
        directWithPct.plan.map((item) => ({ name: item.name, values: item.values })),
        [
          { name: '面料俗称', values: [{ vid: 10011, value: '棉' }] },
          {
            name: '材质成分',
            values: [
              { vid: 10021, value: '棉', tableValue: '95.5' },
              { vid: 10023, value: '氨纶', tableValue: '4.5' },
            ],
          },
        ],
      );

      for (const badValues of [
        ['棉 95%'],
        ['棉 95%', '氨纶'],
        ['棉 95%及以上'],
        ['棉 60%', '氨纶 50%'],
      ]) {
        const failed = buildInitialPropertyPlan([
          { name: '面料俗称', values: ['棉'] },
          { name: '材质成分', values: badValues },
        ], template);
        assert.equal(failed.ok, false);
        assert.ok(failed.issues.includes('required_property_unmapped'));
      }
    });

    it.each([
      ['unmapped required property', [makeRawProp(1001, 2001, '101', '必填项', ['A'], { required: true, important: false })], [{ name: '其他', values: ['X'] }], 'required_property_unmapped'],
      ['atomic multi-value failure on required property when one value is missing', [makeRawProp(1001, 2001, '101', '风格', ['休闲'], { required: true, chooseMaxNum: 2 })], [{ name: '风格', values: ['休闲', '不存在'], refPid: '101' }], 'required_property_unmapped'],
      ['duplicate template refPid fails closed on required property', [makeRawProp(1001, 2001, '101', 'A', ['1'], { required: true }), makeRawProp(1002, 2002, '101', 'B', ['1'], { required: true })], [{ name: 'A', values: ['1'], refPid: '101' }], 'required_property_unmapped'],
    ])('fails closed on %s', (_label, props, sourceProps, expectedIssue) => {
      const result = buildInitialPropertyPlan(sourceProps, makeTemplate(props));
      assert.equal(result.ok, false);
      assert.ok(result.issues.includes(expectedIssue));
      assert.deepEqual(result.plan, []);
    });

    it('atomically skips unmapped optional property and emits property_mapping_partial warning', () => {
      const template = makeTemplate([
        makeRawProp(1001, 2001, '101', '面料俗称', ['棉'], { required: true }),
        makeRawProp(1002, 2002, '102', '可选风格', ['休闲'], { required: false, important: false, chooseMaxNum: 2 }),
      ]);
      const result = buildInitialPropertyPlan([
        { name: '面料俗称', values: ['棉'], refPid: '101' },
        { name: '可选风格', values: ['休闲', '不存在的值'], refPid: '102' },
      ], template);
      assert.equal(result.ok, true);
      assert.equal(result.skippedCount, 1);
      assert.deepEqual(result.warnings, ['property_mapping_partial']);
      assert.deepEqual(result.plan.map((item) => item.name), ['面料俗称']);
    });

    it('skips an unmapped important property without blocking and emits property_mapping_partial', () => {
      const template = makeTemplate([
        makeRawProp(1001, 2001, '101', '面料俗称', ['棉'], { required: true }),
        makeRawProp(1002, 2002, '102', '热门属性', ['值'], { required: false, important: true }),
      ]);
      const noSourceValue = buildInitialPropertyPlan([
        { name: '面料俗称', values: ['棉'], refPid: '101' },
      ], template);
      assert.equal(noSourceValue.ok, true);
      assert.deepEqual(noSourceValue.issues, []);
      assert.equal(noSourceValue.skippedCount, 1);
      assert.deepEqual(noSourceValue.warnings, ['property_mapping_partial']);
      assert.deepEqual(noSourceValue.diagnostics.unmapped_important_names, ['热门属性']);
      assert.equal(noSourceValue.diagnostics.unmapped_important_count, 1);
      assert.deepEqual(noSourceValue.plan.map((item) => item.name), ['面料俗称']);

      const unmatchedValue = buildInitialPropertyPlan([
        { name: '面料俗称', values: ['棉'], refPid: '101' },
        { name: '热门属性', values: ['不存在的值'], refPid: '102' },
      ], template);
      assert.equal(unmatchedValue.ok, true);
      assert.deepEqual(unmatchedValue.issues, []);
      assert.equal(unmatchedValue.skippedCount, 1);
      assert.deepEqual(unmatchedValue.warnings, ['property_mapping_partial']);
      assert.deepEqual(unmatchedValue.diagnostics.unmapped_important_names, ['热门属性']);
    });

    it('fails closed with sanitized drift diagnostics on required unsupported control_type while skipping optional unsupported control_type', () => {
      const templateWithRequiredUnknown = makeTemplate([
        makeRawProp(1001, 2001, '101', '面料俗称', ['棉'], { required: true }),
        makeRawProp(1002, 2002, '102', '安全类别', [], {
          required: true,
          controlType: 9,
          omitValues: true,
        }),
        makeRawProp(1003, 2003, '103', '生产日期', [], {
          required: false,
          important: false,
          controlType: 12,
          omitValues: true,
        }),
      ]);

      const failed = buildInitialPropertyPlan([
        { name: '面料俗称', values: ['棉'], refPid: '101' },
        { name: '安全类别', values: ['A类'], refPid: '102' },
      ], templateWithRequiredUnknown);
      assert.equal(failed.ok, false);
      assert.ok(failed.issues.includes('required_property_unmapped'));
      assert.ok(failed.issues.includes('unsupported_control_type'));
      assert.deepEqual(failed.diagnostics.unsupported_control_types, [9, 12]);
      assert.deepEqual(failed.diagnostics.unmapped_required_names, ['安全类别']);
      assert.equal(failed.diagnostics.unmapped_required_count, 1);

      const err = propertyMappingError(failed);
      assert.ok(err instanceof PddCliError);
      assert.equal(err.code, 'E_BUSINESS');
      assert.deepEqual(err.detail.unsupported_control_types, [9, 12]);
      assert.deepEqual(err.detail.unmapped_required_names, ['安全类别']);
      assert.equal(err.detail.unmapped_required_count, 1);
      assert.equal(Object.hasOwn(err.detail, 'rawTemplate'), false);

      const templateWithOptionalUnknown = makeTemplate([
        makeRawProp(1001, 2001, '101', '面料俗称', ['棉'], { required: true }),
        makeRawProp(1003, 2003, '103', '生产日期', [], {
          required: false,
          important: false,
          controlType: 12,
          omitValues: true,
        }),
      ]);
      const okWithOptionalUnknown = buildInitialPropertyPlan([
        { name: '面料俗称', values: ['棉'], refPid: '101' },
        { name: '生产日期', values: ['2026-01-01'], refPid: '103' },
      ], templateWithOptionalUnknown);
      assert.equal(okWithOptionalUnknown.ok, true);
      assert.equal(okWithOptionalUnknown.skippedCount, 1);
      assert.deepEqual(okWithOptionalUnknown.warnings, ['property_mapping_partial']);
      assert.deepEqual(okWithOptionalUnknown.diagnostics.unsupported_control_types, [12]);
    });
  });

  describe('reconcileDynamicTemplate & convergeDynamicProperties', () => {
    it('merges dynamic definitions with single-module fallback and filters incremental PIDs', () => {
      const base = normalizeGoodsPropertyTemplate(makeTemplate([
        makeRawProp(1001, 2001, '101', '面料俗称', ['棉']),
      ]));
      const initialPlan = buildInitialPropertyPlan([{ name: '面料/材质', values: ['棉'] }], base);
      const mappedPids = new Set(initialPlan.plan.map((p) => String(p.templatePid)));

      const step = reconcileDynamicTemplate({
        sourceProperties: [{ name: '面料/材质', values: ['棉'] }],
        baseTemplate: base,
        mappedTemplatePids: mappedPids,
        candidateDefinitions: [
          makeRawProp(1002, 2002, '102', '材质', ['棉']),
        ],
        visibleLabels: ['面料俗称', '材质'],
      });
      assert.equal(step.ok, true);
      assert.equal(step.converged, false);
      assert.deepEqual(step.addedPlan.map((p) => p.name), ['材质']);
      assert.deepEqual(step.propertyPlan.plan.map((p) => p.name), ['面料俗称', '材质']);
    });

    it.each([
      {
        label: 'conflicting property definition for same templatePid',
        base: normalizeGoodsPropertyTemplate(makeTemplate([
          makeRawProp(1001, 2001, '101', '面料俗称', ['棉']),
        ])),
        candidateDefinitions: [makeRawProp(1001, 2001, '101', '面料俗称', ['涤纶'])],
        visibleLabels: ['面料俗称'],
      },
      {
        label: 'missing templateModuleId when base template has multiple modules',
        base: normalizeGoodsPropertyTemplate({
          id: 9001,
          modules: [
            { id: 8001, propertys: [makeRawProp(1001, 2001, '101', '面料俗称', ['棉'])] },
            { id: 8002, propertys: [makeRawProp(1002, 2002, '102', '风格', ['休闲'], { required: false })] },
          ],
        }),
        candidateDefinitions: [makeRawProp(1003, 2003, '103', '材质', ['棉'])],
        visibleLabels: ['面料俗称', '风格', '材质'],
      },
      {
        label: 'unresolved visible label absent from merged template',
        base: normalizeGoodsPropertyTemplate(makeTemplate([
          makeRawProp(1001, 2001, '101', '面料俗称', ['棉']),
        ])),
        candidateDefinitions: [],
        visibleLabels: ['面料俗称', '未知动态行'],
      },
    ])('rejects $label with dynamic_property_template_invalid', ({ base, candidateDefinitions, visibleLabels }) => {
      const merged = mergeDynamicPropertyTemplate(base, candidateDefinitions, visibleLabels);
      assert.equal(merged.ok, false);
      assert.deepEqual(merged.issues, ['dynamic_property_template_invalid']);
    });

    it('reports sanitized field-level schema drift diagnostics on existing PIDs and propagates them through convergeDynamicProperties', async () => {
      const base = normalizeGoodsPropertyTemplate(makeTemplate([
        makeRawProp(1001, 2001, '101', '面料俗称', ['棉'], { required: true, controlType: 1 }),
      ]));
      const initialPlan = buildInitialPropertyPlan([{ name: '面料俗称', values: ['棉'], refPid: '101' }], base);

      const drifted = mergeDynamicPropertyTemplate(
        base,
        [makeRawProp(1001, 2001, '101', '面料俗称', ['棉', '涤纶'], { required: false, controlType: 18 })],
        ['面料俗称'],
      );
      assert.equal(drifted.ok, false);
      assert.deepEqual(drifted.issues, ['dynamic_property_template_invalid']);
      assert.equal(drifted.diagnostics.reason, 'property_schema_drift');
      assert.deepEqual(drifted.diagnostics.drifted_properties, [{
        template_pid: '1001',
        name: '面料俗称',
        changed_fields: ['required', 'controlType', 'values'],
      }]);

      await assert.rejects(
        convergeDynamicProperties({
          sourceProperties: [{ name: '面料俗称', values: ['棉'], refPid: '101' }],
          initialTemplate: base,
          initialPlan,
          readDynamicTemplate: async () => drifted,
          fillDependentProperties: async () => {},
        }),
        (err) => err instanceof PddCliError
          && err.code === 'E_BUSINESS'
          && err.detail?.issues?.includes('dynamic_property_template_invalid')
          && err.detail?.drift_reason === 'property_schema_drift'
          && err.detail?.drifted_properties?.[0]?.template_pid === '1001'
          && !JSON.stringify(err.detail).includes('涤纶'),
      );
    });

    it('converges within 5 rounds and rejects instability after 5 non-converging rounds', async () => {
      const initialTemplate = normalizeGoodsPropertyTemplate(makeTemplate([
        makeRawProp(1001, 2001, '101', '面料俗称', ['棉']),
      ]));
      const sourceProperties = [
        { name: '面料俗称', values: ['棉'], refPid: '101' },
        { name: '材质', values: ['棉'], refPid: '102' },
        { name: '成分含量', values: ['100%棉'], refPid: '103' },
        { name: '风格', values: ['休闲'], refPid: '104' },
        { name: '领型', values: ['圆领'], refPid: '105' },
        { name: '袖长', values: ['短袖'], refPid: '106' },
      ];
      const initialPlan = buildInitialPropertyPlan(sourceProperties, initialTemplate);

      const dynamicProps = [
        makeRawProp(1002, 2002, '102', '材质', ['棉']),
        makeRawProp(1003, 2003, '103', '成分含量', ['100%棉']),
        makeRawProp(1004, 2004, '104', '风格', ['休闲']),
        makeRawProp(1005, 2005, '105', '领型', ['圆领']),
        makeRawProp(1006, 2006, '106', '袖长', ['短袖']),
      ];

      let round = 0;
      const applied = [];
      const converged = await convergeDynamicProperties({
        sourceProperties,
        initialTemplate,
        initialPlan,
        readDynamicTemplate: async (currentTemplate) => {
          const next = dynamicProps.slice(0, 4)[round++];
          return next
            ? mergeDynamicPropertyTemplate(currentTemplate, [next], currentTemplate.properties.map((p) => p.name).concat(next.name_alias))
            : currentTemplate;
        },
        fillDependentProperties: async (added) => {
          applied.push(added.map((p) => p.name));
        },
      });
      assert.deepEqual(applied, [['材质'], ['成分含量'], ['风格'], ['领型']]);
      assert.equal(converged.propertyPlan.plan.length, 5);

      let unstableRound = 0;
      await assert.rejects(
        convergeDynamicProperties({
          sourceProperties,
          initialTemplate,
          initialPlan,
          readDynamicTemplate: async (currentTemplate) => {
            const next = dynamicProps[unstableRound++];
            return mergeDynamicPropertyTemplate(
              currentTemplate,
              [next],
              currentTemplate.properties.map((p) => p.name).concat(next.name_alias),
            );
          },
          fillDependentProperties: async () => {},
        }),
        (err) => err instanceof PddCliError
          && err.code === 'E_BUSINESS'
          && err.detail?.issues?.includes('dynamic_property_template_unstable'),
      );
    });
  });
});
