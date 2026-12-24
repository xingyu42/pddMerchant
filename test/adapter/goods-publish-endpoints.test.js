import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { PDD_HOME } from '../../src/adapter/auth-state.js';
import {
  GOODS_PUBLISH_CATEGORY_DETAIL,
  GOODS_PUBLISH_CATEGORY_IS_OPEN,
  GOODS_PUBLISH_CREATE_DRAFT,
  GOODS_PUBLISH_TEMPLATE,
  GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY,
  GOODS_PUBLISH_QUERY_SPEC_BY_NAME,
  GOODS_PUBLISH_QUERY_SPEC_NAME_LIST,
  GOODS_PUBLISH_EDIT_DRAFT,
  GOODS_PUBLISH_COMMIT_DETAIL,
  GOODS_PUBLISH_SAVE_DECORATION,
  GOODS_PUBLISH_QUERY_DECORATION,
  GOODS_PUBLISH_SUBMIT,
  GOODS_PUBLISH_UPLOAD_SIGNATURE,
  GOODS_PUBLISH_SIZE_SPEC_CLASS,
  GOODS_PUBLISH_SIZE_SPEC_META,
  GOODS_PUBLISH_SIZE_SPEC_POST,
  GOODS_PUBLISH_COST_TEMPLATE_LIST,
} from '../../src/adapter/endpoints/goods-publish.js';
import { resolveEndpointStrategy } from '../../src/adapter/endpoint-strategy-resolver.js';
import {
  extractSavedTemplateProperties,
} from '../../src/adapter/goods-publish/property-template.js';
import { interpretResponse } from '../../src/adapter/response-interpreter.js';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
import { createSampleRawPublishTemplate } from '../fixtures/test-data.js';

const ALL_PUBLISH_ENDPOINTS = [
  GOODS_PUBLISH_CATEGORY_DETAIL,
  GOODS_PUBLISH_CATEGORY_IS_OPEN,
  GOODS_PUBLISH_CREATE_DRAFT,
  GOODS_PUBLISH_TEMPLATE,
  GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY,
  GOODS_PUBLISH_QUERY_SPEC_BY_NAME,
  GOODS_PUBLISH_QUERY_SPEC_NAME_LIST,
  GOODS_PUBLISH_EDIT_DRAFT,
  GOODS_PUBLISH_COMMIT_DETAIL,
  GOODS_PUBLISH_SAVE_DECORATION,
  GOODS_PUBLISH_QUERY_DECORATION,
  GOODS_PUBLISH_SUBMIT,
  GOODS_PUBLISH_UPLOAD_SIGNATURE,
  GOODS_PUBLISH_SIZE_SPEC_CLASS,
  GOODS_PUBLISH_SIZE_SPEC_META,
  GOODS_PUBLISH_SIZE_SPEC_POST,
  GOODS_PUBLISH_COST_TEMPLATE_LIST,
];

function makeSampleRawTemplate() {
  return createSampleRawPublishTemplate();
}

describe('goods-publish page-api endpoints & template specModule/readback', () => {
  it('registers all goods-publish endpoints as unambiguous page-api specs on PDD_HOME with safe readOnly flags', () => {
    for (const spec of ALL_PUBLISH_ENDPOINTS) {
      const resolved = resolveEndpointStrategy(spec);
      assert.equal(resolved.strategy, 'page-api', spec.name);
      assert.equal(resolved.ambiguous, false, spec.name);
      assert.equal(spec.nav?.url, PDD_HOME, spec.name);
    }

    for (const nonCached of [
      GOODS_PUBLISH_TEMPLATE,
      GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY,
      GOODS_PUBLISH_QUERY_SPEC_BY_NAME,
      GOODS_PUBLISH_COMMIT_DETAIL,
      GOODS_PUBLISH_QUERY_DECORATION,
      GOODS_PUBLISH_UPLOAD_SIGNATURE,
      GOODS_PUBLISH_SIZE_SPEC_POST,
      GOODS_PUBLISH_CREATE_DRAFT,
      GOODS_PUBLISH_EDIT_DRAFT,
      GOODS_PUBLISH_SAVE_DECORATION,
      GOODS_PUBLISH_SUBMIT,
    ]) {
      assert.equal(nonCached.readOnly, false, `${nonCached.name} must not be session-cached`);
    }
  });

  it('normalizes category detail and category_is_open payloads/responses accurately', () => {
    assert.equal(
      GOODS_PUBLISH_CATEGORY_DETAIL.apiUrl({ cat_id: 15068 }),
      '/vodka/v2/mms/category/detail?catId=15068',
    );
    assert.equal(GOODS_PUBLISH_CATEGORY_DETAIL.buildPayload(), null);
    assert.throws(
      () => GOODS_PUBLISH_CATEGORY_DETAIL.apiUrl({}),
      (err) => err instanceof PddCliError && err.code === 'E_USAGE' && err.exitCode === ExitCodes.USAGE,
    );

    const detail = interpretResponse(GOODS_PUBLISH_CATEGORY_DETAIL, {
      status: 200,
      params: { cat_id: 15068 },
      raw: {
        success: true,
        errorCode: 0,
        result: {
          id: 15068,
          cat_id_1: 14966,
          cat_id_2: 14994,
          cat_id_3: 15068,
          cat_id_4: 0,
          cat_id_1_name: '童装/婴儿装/亲子装',
          cat_id_2_name: '套装',
          cat_id_3_name: '套装',
          cat_id_4_name: '',
          price_range_ratio: 2.5,
          cat_qualification_detail: { inValid: false },
        },
      },
    });
    assert.equal(detail.catId, 15068);
    assert.deepEqual(detail.catIds, [14966, 14994, 15068, 0]);
    assert.deepEqual(detail.cats, ['童装/婴儿装/亲子装', '套装', '套装', null]);
    assert.equal(detail.categoryPath, '童装/婴儿装/亲子装 > 套装 > 套装');
    assert.equal(detail.invalidQualification, false);
    assert.equal(detail.priceRangeRatio, 2.5);

    const invalidQual = interpretResponse(GOODS_PUBLISH_CATEGORY_DETAIL, {
      status: 200,
      params: { cat_id: 15068 },
      raw: { success: true, errorCode: 0, result: { id: 15068, cat_qualification_detail: { inValid: true } } },
    });
    assert.equal(invalidQual.invalidQualification, true);

    for (const missingResult of [
      { id: 15068 },
      { id: 15068, cat_qualification_detail: null },
      { id: 15068, cat_qualification_detail: {} },
      { id: 15068, cat_qualification_detail: { inValid: 'false' } },
    ]) {
      const missingQual = interpretResponse(GOODS_PUBLISH_CATEGORY_DETAIL, {
        status: 200,
        params: { cat_id: 15068 },
        raw: { success: true, errorCode: 0, result: missingResult },
      });
      assert.equal(missingQual.invalidQualification, null);
    }

    assert.deepEqual(
      GOODS_PUBLISH_CATEGORY_IS_OPEN.buildPayload({ cat_id: '15068' }),
      { catIdList: [15068] },
    );
    const open = interpretResponse(GOODS_PUBLISH_CATEGORY_IS_OPEN, {
      status: 200,
      params: { cat_id: 15068 },
      raw: { success: true, errorCode: 0, result: { 15068: true } },
    });
    assert.equal(open.open, true);
  });

  it('normalizes template specModule, savedProperties readback, and template URLs with optional draft IDs', () => {
    assert.equal(
      GOODS_PUBLISH_TEMPLATE.apiUrl({ cat_id: 15068 }),
      '/draco-ms/mms/template/mall?catId=15068',
    );
    assert.equal(
      GOODS_PUBLISH_TEMPLATE.apiUrl({ cat_id: 15068, goods_commit_id: '2087', goods_id: '1042' }),
      '/draco-ms/mms/template/mall?catId=15068&goodsCommitId=2087&goodsId=1042',
    );

    const rawTemplate = makeSampleRawTemplate();
    const normalized = interpretResponse(GOODS_PUBLISH_TEMPLATE, {
      status: 200,
      params: { cat_id: 15068, goods_commit_id: '2087', goods_id: '1042' },
      raw: rawTemplate,
    });
    assert.equal(normalized.ok, true);
    assert.equal(normalized.propertysTid, 63525);
    assert.deepEqual(normalized.specModule, {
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
          values: [{ vid: 5001, value: '黑色', specId: 49751, group: { id: 1, name: '黑系' } }],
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
          values: [{ vid: 6001, value: '110', specId: 1445179317, group: { id: 15, name: '身高' } }],
        },
      ],
    });

    assert.equal(normalized.savedProperties.ok, true);
    assert.equal(normalized.savedProperties.regular.length, 2);
    assert.equal(normalized.savedProperties.spec.length, 2);
    assert.equal(normalized.savedProperties.all.length, 4);
    assert.equal(normalized.savedProperties.spec[0].img_url, 'https://img.pddpic.com/black-preview.jpg');
    assert.equal(normalized.savedProperties.spec[0].parent_spec_id, 8640);
    assert.equal(normalized.savedProperties.spec[0].group_id, 1);
    assert.equal(normalized.savedProperties.spec[0].value_unit, '');
    assert.equal(normalized.savedProperties.spec[0].note, '');
    assert.equal(normalized.savedProperties.spec[1].parent_spec_id, 1445193069);
    assert.equal(normalized.savedProperties.spec[1].value_unit, 'cm');
    assert.equal(normalized.savedProperties.spec[1].note, '身高');
    assert.equal(normalized.savedProperties.spec[1].group_id, 15);
    assert.equal(normalized.savedProperties.spec[1].template_module_id, 92008);
    assert.equal(normalized.savedProperties.spec[1].template_pid, 671072);
    assert.equal(normalized.savedProperties.spec[1].pid, 251);

    assert.deepEqual(extractSavedTemplateProperties({ success: false, errorCode: 40001 }), {
      ok: false,
      regular: [],
      spec: [],
      all: [],
    });
  });

  it('accepts custom spec_module selections with group_vo: {} and normalizes vid 0/"0" to null while rejecting invalid shapes', () => {
    const customColors = [
      {
        p_unit: '',
        vid: 0,
        v_value: '卡其色(324卫衣) 加绒加厚',
        ref_pid: 843,
        parent_spec_id: 8640,
        spec_id: 31958274901,
        note: '',
        img_url: 'https://img.pddpic.com/khaki.jpg',
        group_vo: {},
      },
      {
        p_unit: '',
        vid: '0',
        v_value: '咖啡色(324卫衣) 加绒加厚',
        ref_pid: 843,
        parent_spec_id: 8640,
        spec_id: 31958274902,
        note: '',
        img_url: 'https://img.pddpic.com/coffee.jpg',
        group_vo: {},
      },
    ];
    const template = makeSampleRawTemplate();
    const regularProp = template.result.modules[0].propertys[0];
    regularProp.goods_properties = [{ ...regularProp.goods_properties[0], vid: 0 }];
    const colorProp = template.result.spec_module.properties[0];
    colorProp.goods_properties = structuredClone(customColors);
    colorProp.custom_goods_properties = structuredClone(customColors);

    const extracted = extractSavedTemplateProperties(template);
    assert.equal(extracted.ok, true);
    assert.equal(Object.hasOwn(extracted, 'issue'), false);
    assert.equal(extracted.regular[0].vid, 0);
    assert.equal(extracted.spec.length, 3);
    for (const entry of extracted.spec.slice(0, 2)) {
      assert.equal(entry.vid, null);
      assert.equal(Object.hasOwn(entry, 'group_id'), false);
    }
    assert.equal(extracted.spec[2].vid, 6001);
    assert.equal(extracted.spec[2].group_id, 15);

    const negativeVidTemplate = makeSampleRawTemplate();
    negativeVidTemplate.result.spec_module.properties[0].goods_properties = [
      { ...customColors[0], vid: -1 },
    ];
    const negativeExtracted = extractSavedTemplateProperties(negativeVidTemplate);
    assert.equal(negativeExtracted.ok, true);
    assert.equal(negativeExtracted.spec[0].vid, -1);

    for (const badGroupVo of [{ name: '黑系' }, { id: 0 }, { extra: 1 }, [], 'bad']) {
      const badTemplate = makeSampleRawTemplate();
      const badColor = badTemplate.result.spec_module.properties[0];
      const badEntry = { ...customColors[0], group_vo: badGroupVo };
      badColor.goods_properties = [badEntry];
      badColor.custom_goods_properties = [badEntry];
      const result = extractSavedTemplateProperties(badTemplate);
      assert.equal(result.ok, false, JSON.stringify(badGroupVo));
      assert.equal(result.issue, 'draft_custom_properties_unsupported', JSON.stringify(badGroupVo));
    }
  });

  it('builds exact payloads and normalizers for template_with_property, spec lookup, draft CRUD, decoration, signature, and cost templates', () => {
    assert.deepEqual(
      GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY.buildPayload({
        cat_id: '15068',
        property_list: [{ ref_pid: 321, vid: 100, value: '棉' }],
      }),
      {
        cat_id: 15068,
        goods_type: 1,
        second_hand: 0,
        property_list: [{ ref_pid: 321, vid: 100, value: '棉' }],
      },
    );
    const dynamicRes = interpretResponse(GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY, {
      status: 200,
      raw: makeSampleRawTemplate(),
    });
    assert.equal(dynamicRes.ok, true);
    assert.equal(dynamicRes.specModule?.moduleId, 92008);

    assert.deepEqual(
      GOODS_PUBLISH_QUERY_SPEC_BY_NAME.buildPayload({ cat_id: '15021', parent_id: '1445193069', name: '110' }),
      { cat_id: 15021, parent_id: 1445193069, name: '110' },
    );
    assert.equal(
      interpretResponse(GOODS_PUBLISH_QUERY_SPEC_BY_NAME, {
        status: 200,
        raw: { success: true, errorCode: 0, result: 1445179317 },
      }).specId,
      1445179317,
    );

    assert.deepEqual(GOODS_PUBLISH_QUERY_SPEC_NAME_LIST.buildPayload({ cat_id: '15068' }), { cat_id: 15068 });
    const specNames = interpretResponse(GOODS_PUBLISH_QUERY_SPEC_NAME_LIST, {
      status: 200,
      raw: {
        success: true,
        errorCode: 0,
        result: [{ key: 'type1', id: 27205, label: '颜色', is_recommended: true }],
      },
    });
    assert.deepEqual(specNames.specs, [{ id: 27205, label: '颜色', key: 'type1', recommended: true }]);

    assert.deepEqual(
      GOODS_PUBLISH_CREATE_DRAFT.buildPayload({ cat_id: 15068, cat_ids: [14966, 14994, 15068, 0], cats: ['A', 'B', 'C', null] }),
      { cat_id: 15068, cat_ids: [14966, 14994, 15068, 0], cats: ['A', 'B', 'C', null] },
    );
    for (const result of [
      { goods_commit_id: '', goods_id: null },
      { goods_commit_id: ' undefined ', goods_id: 1042 },
      { goods_commit_id: 2087, goods_id: 'undefined' },
      { goods_commit_id: 'null', goods_id: 1042 },
      { goods_commit_id: 2087, goods_id: ' ' },
      { goods_commit_id: 0, goods_id: 1042 },
      { goods_commit_id: 2087, goods_id: 0 },
      { goods_commit_id: {}, goods_id: 1042 },
      { goods_commit_id: 2087, goods_id: {} },
      { goods_commit_id: true, goods_id: 1042 },
      { goods_commit_id: 2087, goods_id: true },
      { goods_commit_id: '-1', goods_id: 1042 },
      { goods_commit_id: 2087, goods_id: '-1' },
      { goods_commit_id: 'abc', goods_id: 1042 },
      { goods_commit_id: 2087, goods_id: 'abc' },
      { goods_commit_id: '0123', goods_id: 1042 },
      { goods_commit_id: 1.5, goods_id: 1042 },
      { goods_commit_id: Number.MAX_SAFE_INTEGER + 1, goods_id: 1042 },
    ]) {
      assert.throws(
        () => interpretResponse(GOODS_PUBLISH_CREATE_DRAFT, {
          status: 200,
          raw: { success: true, errorCode: 0, result },
        }),
        (err) => err instanceof PddCliError
          && err.code === 'E_NETWORK'
          && err.exitCode === ExitCodes.NETWORK
          && err.detail?.endpoint === 'goods.publish.create_draft',
      );
    }
    const bigIntString = GOODS_PUBLISH_CREATE_DRAFT.normalize({
      goods_commit_id: '2087006046221234567',
      goods_id: '1042058493807123456',
    });
    assert.equal(bigIntString.goods_commit_id, '2087006046221234567');
    assert.equal(bigIntString.goods_id, '1042058493807123456');
    const trimmed = GOODS_PUBLISH_CREATE_DRAFT.normalize({ goods_commit_id: ' 2087 ', goods_id: ' 1042 ' });
    assert.equal(trimmed.goods_commit_id, '2087');
    assert.equal(trimmed.goods_id, '1042');
    assert.deepEqual(
      interpretResponse(GOODS_PUBLISH_CREATE_DRAFT, {
        status: 200,
        raw: { success: true, errorCode: 0, result: { goods_commit_id: 2087, goods_id: 1042 } },
      }),
      {
        goods_commit_id: '2087',
        goods_id: 1042,
        raw: { success: true, errorCode: 0, result: { goods_commit_id: 2087, goods_id: 1042 } },
      },
    );
    assert.deepEqual(GOODS_PUBLISH_EDIT_DRAFT.buildPayload({ payload: { goods_name: 'T' } }), { goods_name: 'T' });
    assert.deepEqual(
      GOODS_PUBLISH_COMMIT_DETAIL.buildPayload({ goods_commit_id: '2087', goods_id: '1042' }),
      { goods_commit_id: '2087', goods_id: '1042' },
    );
    assert.deepEqual(
      interpretResponse(GOODS_PUBLISH_COMMIT_DETAIL, {
        status: 200,
        raw: { success: true, errorCode: 0, result: { id: 2087, goods_name: 'Tee' } },
      }).detail,
      { id: 2087, goods_name: 'Tee' },
    );

    const floors = [{ type: 'image', content_list: [{ img_url: 'https://img.pddpic.com/d1.jpg', width: 500, height: 500 }] }];
    assert.deepEqual(
      GOODS_PUBLISH_SAVE_DECORATION.buildPayload({
        goods_id: 1042,
        goods_commit_id: 2087,
        decoration_floor_list: floors,
      }),
      { goods_id: 1042, goods_commit_id: 2087, decoration_floor_list: floors },
    );
    assert.deepEqual(
      GOODS_PUBLISH_QUERY_DECORATION.buildPayload({ goods_commit_id: 2087, goods_id: 1042 }),
      { goods_commit_id: 2087, goods_id: 1042 },
    );
    assert.equal(
      interpretResponse(GOODS_PUBLISH_QUERY_DECORATION, {
        status: 200,
        raw: { success: true, errorCode: 0, result: { floor_list: floors } },
      }).floorList.length,
      1,
    );

    assert.deepEqual(
      GOODS_PUBLISH_SUBMIT.buildPayload({ goods_commit_id: '2087', goods_id: '1042' }),
      { goods_commit_id: '2087', goods_id: '1042' },
    );

    assert.deepEqual(GOODS_PUBLISH_UPLOAD_SIGNATURE.buildPayload({}), { bucket_tag: 'mms-material-img' });
    assert.deepEqual(
      interpretResponse(GOODS_PUBLISH_UPLOAD_SIGNATURE, {
        status: 200,
        raw: { success: true, error_code: 1000000, result: { signature: 'SECRET_SIGN_TOKEN' } },
      }),
      { signature: 'SECRET_SIGN_TOKEN' },
    );
    assert.throws(
      () => interpretResponse(GOODS_PUBLISH_UPLOAD_SIGNATURE, {
        status: 200,
        raw: { success: false, error_code: 9001, result: { signature: 'LEAK_CHECK_SIGN' } },
      }),
      (err) => err instanceof PddCliError
        && !JSON.stringify(err.detail).includes('LEAK_CHECK_SIGN'),
    );

    assert.deepEqual(GOODS_PUBLISH_SIZE_SPEC_CLASS.buildPayload({ cat_id: '15068' }), { cat_id: 15068 });
    assert.equal(
      interpretResponse(GOODS_PUBLISH_SIZE_SPEC_CLASS, {
        status: 200,
        raw: { success: true, errorCode: 0, result: { cat_id: 15068, leaf_class_id: 20 } },
      }).leafClassId,
      20,
    );
    assert.equal(
      interpretResponse(GOODS_PUBLISH_SIZE_SPEC_CLASS, {
        status: 200,
        raw: { success: true, errorCode: 0, result: null },
      }).leafClassId,
      null,
    );
    assert.deepEqual(GOODS_PUBLISH_SIZE_SPEC_META.buildPayload({ class_id: '20' }), { class_id: 20 });
    assert.deepEqual(
      interpretResponse(GOODS_PUBLISH_SIZE_SPEC_META, {
        status: 200,
        raw: { success: true, errorCode: 0, result: { groups: [{ id: 9, name: '身高' }] } },
      }).groups,
      [{ id: 9, name: '身高' }],
    );
    assert.equal(
      interpretResponse(GOODS_PUBLISH_SIZE_SPEC_POST, {
        status: 200,
        raw: { success: true, errorCode: 0, result: 363859086 },
      }).sizeSpecId,
      363859086,
    );

    assert.deepEqual(
      interpretResponse(GOODS_PUBLISH_COST_TEMPLATE_LIST, {
        status: 200,
        raw: { cost_template_list: [{ id: 1 }] },
      }).templates,
      [{ id: 1 }],
    );
  });
});
