import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { PDD_HOME } from '../../src/adapter/auth-state.js';
import {
  GOODS_LIST,
  GOODS_UPDATE_STATUS,
  GOODS_UPDATE_PRICE,
  GOODS_UPDATE_STOCK,
  GOODS_UPDATE_TITLE,
} from '../../src/adapter/endpoints/goods.js';

describe('goods list server-side filter payload contract', () => {
  it('omits filter keys by default and serializes goods_id_list / goods_name when supplied', () => {
    const base = GOODS_LIST.buildPayload({ page: 2, size: 20, status: 'offline' });
    assert.deepEqual(base, {
      pre_sale_type: 4,
      page: 2,
      out_goods_sn_gray_flag: true,
      shipment_time_type: 3,
      is_onsale: 0,
      sold_out: 0,
      size: 20,
    });
    assert.equal('goods_id_list' in base, false);
    assert.equal('goods_name' in base, false);

    const filtered = GOODS_LIST.buildPayload({
      page: 1,
      size: 10,
      status: 'onsale',
      goodsIds: ['101', ' 102 '],
      keyword: '  茶杯  ',
    });
    assert.deepEqual(filtered.goods_id_list, ['101', '102']);
    assert.equal(filtered.goods_name, '茶杯');
  });
});

describe('goods update write endpoints page-api contract', () => {
  it('runs price, stock and title writes via page-api from PDD_HOME while keeping status on legacy DOM flow', () => {
    for (const [spec, apiUrl] of [
      [GOODS_UPDATE_PRICE, '/guide-api/mms/sync/edit/price'],
      [GOODS_UPDATE_STOCK, '/guide-api/mms/sync/edit/quantity'],
      [GOODS_UPDATE_TITLE, '/guide-api/mms/goodsName/batch_edit'],
    ]) {
      assert.equal(spec.strategy, 'page-api', spec.name);
      assert.equal(spec.nav.url, PDD_HOME, spec.name);
      assert.equal(spec.apiUrl, apiUrl, spec.name);
      assert.equal(typeof spec.buildPayload, 'function', spec.name);
      assert.equal(spec.trigger, undefined, spec.name);
    }
    assert.equal(GOODS_UPDATE_STATUS.strategy, undefined);
    assert.equal(typeof GOODS_UPDATE_STATUS.trigger, 'function');
  });

  it('builds exact write payloads and reads fail_goods_num from both raw and page-api wrapped envelopes', () => {
    assert.deepEqual(GOODS_UPDATE_PRICE.buildPayload({ goods_id: 101, sku_id: 'sku-1', price: 2990 }), {
      goods_list: [{ goods_id: 101, sku_info_list: [{ sku_id: 'sku-1', price: 2990, multi_price: 2990 }] }],
    });
    assert.deepEqual(GOODS_UPDATE_STOCK.buildPayload({ goods_id: 101, quantity: 0 }), {
      goods_list: [{ goods_id: 101, sku_info_list: [{ sku_id: null, quantity: 0 }] }],
    });
    assert.deepEqual(GOODS_UPDATE_TITLE.buildPayload({ goods_id: 101, title: 'Synthetic Tea' }), {
      goods_id2_name: { 101: 'Synthetic Tea' },
    });

    assert.equal(GOODS_UPDATE_PRICE.normalize({ success: true, fail_goods_num: 2 }).fail_goods_num, 2);
    assert.equal(GOODS_UPDATE_PRICE.normalize({ success: true, errorCode: 0, result: { fail_goods_num: 1 } }).fail_goods_num, 1);
    assert.equal(GOODS_UPDATE_STOCK.normalize({ success: true, errorCode: 0, result: { fail_goods_num: 3 } }).fail_goods_num, 3);
    assert.equal(GOODS_UPDATE_STOCK.normalize({ success: true }).fail_goods_num, 0);
  });
});
