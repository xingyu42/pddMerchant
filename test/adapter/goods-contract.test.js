import { describe, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { PDD_HOME } from '../../src/adapter/auth-state.js';
import { EndpointClient } from '../../src/adapter/endpoint-client.js';
import { resolveEndpointStrategy } from '../../src/adapter/endpoint-strategy-resolver.js';
import { interpretResponse } from '../../src/adapter/response-interpreter.js';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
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
  it('runs status, price, stock and title writes via page-api from PDD_HOME without legacy DOM triggers', () => {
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
      assert.equal(spec.readOnly, undefined, spec.name);
    }

    assert.equal(GOODS_UPDATE_STATUS.name, 'goods.update.status');
    assert.equal(GOODS_UPDATE_STATUS.strategy, 'page-api');
    assert.equal(GOODS_UPDATE_STATUS.nav.url, PDD_HOME);
    assert.equal(typeof GOODS_UPDATE_STATUS.apiUrl, 'function');
    assert.equal(typeof GOODS_UPDATE_STATUS.buildPayload, 'function');
    assert.equal(GOODS_UPDATE_STATUS.trigger, undefined);
    assert.equal(GOODS_UPDATE_STATUS.requiredTrigger, undefined);
    assert.equal(GOODS_UPDATE_STATUS.urlPattern, undefined);
    assert.equal(GOODS_UPDATE_STATUS.readOnly, undefined);
    assert.deepEqual(resolveEndpointStrategy(GOODS_UPDATE_STATUS), {
      strategy: 'page-api',
      explicit: true,
      ambiguous: false,
    });
    assert.equal(GOODS_UPDATE_STATUS.apiUrl({ status: 'onsale' }), '/vodka/v2/mms/pc/onSale');
    assert.equal(GOODS_UPDATE_STATUS.apiUrl({ status: 'offline' }), '/vodka/v2/mms/pc/offSale');
  });

  it('fails closed with E_USAGE when GOODS_UPDATE_STATUS receives an unexpected status', () => {
    for (const params of [undefined, {}, { status: '' }, { status: 'paused' }, { status: 'toString' }]) {
      assert.throws(() => GOODS_UPDATE_STATUS.apiUrl(params), (error) => {
        assert.ok(error instanceof PddCliError);
        assert.equal(error.code, 'E_USAGE');
        assert.equal(error.exitCode, ExitCodes.USAGE);
        return true;
      });
    }
  });

  it('builds exact write payloads and reads fail_goods_num from both raw and page-api wrapped envelopes', () => {
    assert.deepEqual(GOODS_UPDATE_STATUS.buildPayload({ goods_id: 123 }), { goodsId: 123 });
    assert.deepEqual(GOODS_UPDATE_STATUS.buildPayload({ goods_id: 123, status: 'onsale' }), { goodsId: 123 });
    assert.deepEqual(GOODS_UPDATE_PRICE.buildPayload({ goods_id: 101, sku_id: 'sku-1', price: 2990 }), {
      goods_list: [{ goods_id: 101, sku_info_list: [{ sku_id: 'sku-1', price: 2990, multi_price: 2990 }] }],
    });
    assert.deepEqual(GOODS_UPDATE_STOCK.buildPayload({ goods_id: 101, quantity: 0 }), {
      goods_list: [{ goods_id: 101, sku_info_list: [{ sku_id: null, quantity: 0 }] }],
    });
    assert.deepEqual(GOODS_UPDATE_TITLE.buildPayload({ goods_id: 101, title: 'Synthetic Tea' }), {
      goods_id2_name: { 101: 'Synthetic Tea' },
    });

    const statusSuccess = { success: true, errorCode: 0, result: {} };
    assert.deepEqual(GOODS_UPDATE_STATUS.normalize(statusSuccess), { success: true, raw: statusSuccess });
    assert.equal(GOODS_UPDATE_PRICE.normalize({ success: true, fail_goods_num: 2 }).fail_goods_num, 2);
    assert.equal(GOODS_UPDATE_PRICE.normalize({ success: true, errorCode: 0, result: { fail_goods_num: 1 } }).fail_goods_num, 1);
    assert.equal(GOODS_UPDATE_STOCK.normalize({ success: true, errorCode: 0, result: { fail_goods_num: 3 } }).fail_goods_num, 3);
    assert.equal(GOODS_UPDATE_STOCK.normalize({ success: true }).fail_goods_num, 0);
  });

  it('interprets GOODS_UPDATE_STATUS success envelopes and maps upstream business error codes', () => {
    const okRaw = { success: true, errorCode: 0, result: {} };
    assert.deepEqual(
      interpretResponse(GOODS_UPDATE_STATUS, { status: 200, raw: okRaw, retries: 0, url: '/vodka/v2/mms/pc/onSale' }),
      { success: true, raw: okRaw },
    );

    for (const [errorCode, errorMsg] of [
      [1000001, '商品已下架'],
      [1000002, '商品已上架'],
      [1000163, '低价风险提醒'],
    ]) {
      assert.throws(
        () => interpretResponse(GOODS_UPDATE_STATUS, {
          status: 200,
          raw: { success: false, errorCode, errorMsg },
          retries: 0,
          url: '/vodka/v2/mms/pc/onSale',
        }),
        (error) => {
          assert.ok(error instanceof PddCliError);
          assert.equal(error.code, 'E_BUSINESS');
          assert.equal(error.exitCode, ExitCodes.BUSINESS);
          assert.equal(error.message, errorMsg);
          assert.equal(error.detail.errorCode, errorCode);
          return true;
        },
      );
    }
  });

  it('dispatches GOODS_UPDATE_STATUS through EndpointClient as page-api POST and rejects invalid status before transport', async () => {
    const send = vi.fn(async () => ({ status: 200, raw: { success: true, errorCode: 0, result: {} } }));
    const client = new EndpointClient({ transport: { send, requiresPage: false, skipRateLimit: true } });

    const onsale = await client.call(GOODS_UPDATE_STATUS, { goods_id: 123, status: 'onsale' });
    assert.equal(onsale.success, true);
    assert.deepEqual(send.mock.calls[0][2].pageApiRequest, {
      apiUrl: '/vodka/v2/mms/pc/onSale',
      method: 'POST',
      payload: { goodsId: 123 },
    });

    const offline = await client.call(GOODS_UPDATE_STATUS, { goods_id: 456, status: 'offline' });
    assert.equal(offline.success, true);
    assert.deepEqual(send.mock.calls[1][2].pageApiRequest, {
      apiUrl: '/vodka/v2/mms/pc/offSale',
      method: 'POST',
      payload: { goodsId: 456 },
    });

    await assert.rejects(
      () => client.call(GOODS_UPDATE_STATUS, { goods_id: 789, status: 'invalid' }),
      (error) => error instanceof PddCliError && error.code === 'E_USAGE' && error.exitCode === ExitCodes.USAGE,
    );
    assert.equal(send.mock.calls.length, 2);
  });
});
