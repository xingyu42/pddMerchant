import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
import {
  SUPPORTED_CONTROL_TYPES,
  getPropertyHandler,
  encodePlannedPropertyOutbound,
  encodePropertyPlanOutbound,
} from '../../src/adapter/goods-publish/property-handlers.js';

describe('property-handlers registry', () => {
  it('registers supported control types 0, 1, 18 and returns fail-closed unsupported handler for unknown types', () => {
    assert.deepEqual([...SUPPORTED_CONTROL_TYPES], [0, 1, 18]);

    assert.equal(getPropertyHandler(0).kind, 'free_text');
    assert.equal(getPropertyHandler(0).supported, true);
    assert.equal(getPropertyHandler(0).isEnumerated, false);

    assert.equal(getPropertyHandler(1).kind, 'enumerated');
    assert.equal(getPropertyHandler(1).supported, true);
    assert.equal(getPropertyHandler(1).isEnumerated, true);

    assert.equal(getPropertyHandler(18).kind, 'ingredient_list');
    assert.equal(getPropertyHandler(18).supported, true);
    assert.equal(getPropertyHandler(18).isEnumerated, true);

    for (const unknown of [9, 99, -1, null, undefined, '', 'bad', Number.NaN]) {
      const handler = getPropertyHandler(unknown);
      assert.equal(handler.kind, 'unsupported');
      assert.equal(handler.supported, false);
      assert.equal(handler.isEnumerated, false);
      assert.equal(handler.matchValues({ name: 'X', values: ['A'] }, { controlType: unknown, values: [] }), null);
      assert.equal(handler.matchesOutbound({}, { controlType: unknown }, { value: 'A' }), false);
    }
  });

  it('handles controlType=0 free-text matching, outbound serialization, and round-trip matching', () => {
    const handler = getPropertyHandler(0);
    const templateProp = {
      templateModuleId: 8001,
      templatePid: 1003,
      pid: 2003,
      refPid: '',
      name: '货号',
      controlType: 0,
      chooseMaxNum: 1,
      values: [],
    };

    const matched = handler.matchValues({ name: '货号', values: ['TEE—2026 / TEE-2026'] }, templateProp);
    assert.deepEqual(matched, [{ vid: null, value: 'TEE-2026' }]);
    assert.equal(handler.matchValues({ name: '货号', values: ['A', 'B'] }, templateProp), null);
    assert.equal(handler.matchValues({ name: '货号', values: ['   '] }, templateProp), null);

    const planned = { ...templateProp, values: matched };
    const outbound = encodePlannedPropertyOutbound(planned);
    assert.deepEqual(outbound, [{
      template_module_id: 8001,
      template_pid: 1003,
      pid: 2003,
      value: 'TEE-2026',
      value_unit: '',
      content: '',
    }]);
    assert.equal(handler.matchesOutbound(outbound[0], planned, planned.values[0]), true);
    assert.equal(handler.matchesOutbound({ ...outbound[0], value: 'OTHER' }, planned, planned.values[0]), false);
  });

  it('handles controlType=1 enumerated matching, outbound serialization, and vid-authoritative matching', () => {
    const handler = getPropertyHandler(1);
    const templateProp = {
      templateModuleId: 8001,
      templatePid: 1001,
      pid: 2001,
      refPid: '101',
      name: '面料俗称',
      controlType: 1,
      chooseMaxNum: 2,
      values: [
        { vid: 10011, value: '棉' },
        { vid: 10012, value: '法兰绒' },
      ],
    };

    const matched = handler.matchValues({ name: '面料/材质', values: ['法兰绒/涤纶'] }, templateProp);
    assert.deepEqual(matched, [{ vid: 10012, value: '法兰绒' }]);

    const planned = { ...templateProp, values: matched };
    const outbound = encodePlannedPropertyOutbound(planned);
    assert.deepEqual(outbound, [{
      template_module_id: 8001,
      template_pid: 1001,
      pid: 2001,
      ref_pid: 101,
      vid: 10012,
      value: '法兰绒',
      value_unit: '',
      content: '',
    }]);
    assert.equal(handler.matchesOutbound(outbound[0], planned, planned.values[0]), true);
    assert.equal(handler.matchesOutbound({ ...outbound[0], value: 'formatted' }, planned, planned.values[0]), true);
    assert.equal(handler.matchesOutbound({ ...outbound[0], vid: 99999 }, planned, planned.values[0]), false);
  });

  it('handles controlType=18 IngredientList with exact integer tenths validation and outbound round-trip', () => {
    const handler = getPropertyHandler(18);
    const templateProp = {
      templateModuleId: 8001,
      templatePid: 671428,
      pid: 16,
      refPid: '3292',
      name: '材质成分',
      controlType: 18,
      chooseMaxNum: 7,
      values: [
        { vid: 10571, value: '棉' },
        { vid: 10572, value: '涤纶(聚酯纤维)' },
        { vid: 12962, value: '氨纶' },
      ],
    };

    const threeWay = handler.matchValues(
      { name: '材质成分', values: ['棉 33.3%', '涤纶（聚酯纤维） 33.3%', '氨纶 33.4%'] },
      templateProp,
    );
    assert.deepEqual(threeWay, [
      { vid: 10571, value: '棉', tableValue: '33.3' },
      { vid: 10572, value: '涤纶(聚酯纤维)', tableValue: '33.3' },
      { vid: 12962, value: '氨纶', tableValue: '33.4' },
    ]);

    const plannedWithPct = { ...templateProp, values: threeWay };
    const outboundWithPct = encodePlannedPropertyOutbound(plannedWithPct);
    assert.equal(outboundWithPct.length, 3);
    assert.deepEqual(outboundWithPct[0], {
      template_module_id: 8001,
      template_pid: 671428,
      pid: 16,
      ref_pid: 3292,
      vid: 10571,
      content: '棉',
      table_info_dto: { table_value_list: [{ value: '33.3', unit: '%' }] },
    });
    for (let i = 0; i < threeWay.length; i += 1) {
      assert.equal(handler.matchesOutbound(outboundWithPct[i], plannedWithPct, threeWay[i]), true);
    }

    const splitMatched = handler.matchValues(
      { name: '面料/材质', values: ['法兰绒/涤纶（聚酯纤维）'] },
      templateProp,
    );
    assert.deepEqual(splitMatched, [{ vid: 10572, value: '涤纶(聚酯纤维)' }]);
    const plannedOmitted = { ...templateProp, values: splitMatched };
    const outboundOmitted = encodePlannedPropertyOutbound(plannedOmitted);
    assert.deepEqual(outboundOmitted, [{
      template_module_id: 8001,
      template_pid: 671428,
      pid: 16,
      ref_pid: 3292,
      vid: 10572,
      content: '涤纶(聚酯纤维)',
      table_info_dto: { table_value_list: [{ value: null, unit: '%' }] },
    }]);
    assert.equal(handler.matchesOutbound(outboundOmitted[0], plannedOmitted, splitMatched[0]), true);

    for (const invalidValues of [
      ['棉 0%', '氨纶 100%'],
      ['棉 95.55%', '氨纶 4.45%'],
      ['棉 95%', '棉 5%'],
      ['棉 95%及以上'],
      ['棉 50%', '氨纶 49.9%'],
      ['棉 50%', '氨纶'],
    ]) {
      assert.equal(handler.matchValues({ name: '材质成分', values: invalidValues }, templateProp), null);
    }
  });

  it('throws fail-closed E_BUSINESS with unsupported_control_type when encoding an unsupported controlType', () => {
    const plan = [{
      templateModuleId: 8001,
      templatePid: 9001,
      pid: 3001,
      refPid: '',
      name: '未知控件属性',
      controlType: 9,
      values: [{ vid: null, value: 'X' }],
    }];

    assert.throws(
      () => encodePropertyPlanOutbound(plan),
      (err) => err instanceof PddCliError
        && err.code === 'E_BUSINESS'
        && err.exitCode === ExitCodes.BUSINESS
        && err.detail?.issue === 'unsupported_control_type'
        && err.detail?.control_type === 9,
    );
  });
});
