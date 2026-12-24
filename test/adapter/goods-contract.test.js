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
  sanitizeFailComment,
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
    assert.deepEqual(GOODS_UPDATE_PRICE.buildPayload({
      goods_id: 101,
      sku_info_list: [{ sku_id: '10001', price: 3990, multi_price: 2990 }],
    }), {
      goods_list: [{
        goods_id: 101,
        sku_info_list: [{ sku_id: '10001', price: 3990, multi_price: 2990 }],
      }],
    });
    assert.deepEqual(GOODS_UPDATE_PRICE.buildPayload({
      goods_id: 101,
      market_price: null,
      sku_info_list: [
        { sku_id: '90071992547409999', price: 3990, multi_price: 2990 },
        { sku_id: 10002, price: 4990, multi_price: 3590 },
      ],
    }), {
      goods_list: [{
        goods_id: 101,
        sku_info_list: [
          { sku_id: '90071992547409999', price: 3990, multi_price: 2990 },
          { sku_id: '10002', price: 4990, multi_price: 3590 },
        ],
      }],
    });
    assert.deepEqual(GOODS_UPDATE_PRICE.buildPayload({
      goods_id: 101,
      market_price: 5990,
      sku_info_list: [{ sku_id: '10001', price: 3990, multi_price: 2990 }],
    }), {
      goods_list: [{
        goods_id: 101,
        market_price: 5990,
        sku_info_list: [{ sku_id: '10001', price: 3990, multi_price: 2990 }],
      }],
    });
    assert.deepEqual(GOODS_UPDATE_STOCK.buildPayload({ goods_id: 101, quantity: 0 }), {
      goods_list: [{ goods_id: 101, sku_info_list: [{ sku_id: null, quantity: 0 }] }],
    });
    assert.deepEqual(GOODS_UPDATE_TITLE.buildPayload({ goods_id: 101, title: 'Synthetic Tea' }), {
      goods_id2_name: { 101: 'Synthetic Tea' },
    });

    const statusSuccess = { success: true, errorCode: 0, result: {} };
    assert.deepEqual(GOODS_UPDATE_STATUS.normalize(statusSuccess), { success: true, raw: statusSuccess });
    assert.deepEqual(GOODS_UPDATE_PRICE.normalize({ success: true, success_goods_num: 1, fail_goods_num: 0 }), {
      success: true,
      success_goods_num: 1,
      fail_goods_num: 0,
      fail_goods_list: [],
      raw: { success: true, success_goods_num: 1, fail_goods_num: 0 },
    });
    assert.deepEqual(GOODS_UPDATE_PRICE.normalize({
      success: true,
      errorCode: 0,
      result: { success_goods_num: 0, fail_goods_num: 1 },
    }), {
      success: false,
      success_goods_num: 0,
      fail_goods_num: 1,
      fail_goods_list: [],
      raw: { success: true, errorCode: 0, result: { success_goods_num: 0, fail_goods_num: 1 } },
    });
    assert.equal(GOODS_UPDATE_STOCK.normalize({ success: true, errorCode: 0, result: { fail_goods_num: 3 } }).fail_goods_num, 3);
    assert.equal(GOODS_UPDATE_STOCK.normalize({ success: true }).fail_goods_num, 0);
  });

  it('rejects invalid GOODS_UPDATE_PRICE payloads with E_USAGE', () => {
    const invalidPayloads = [
      { goods_id: 101 },
      { goods_id: 101, sku_info_list: [] },
      { goods_id: 101, sku_info_list: [null] },
      { goods_id: 101, sku_info_list: [{ sku_id: 'sku-1', price: 3990, multi_price: 2990 }] },
      { goods_id: 101, sku_info_list: [{ sku_id: '0123', price: 3990, multi_price: 2990 }] },
      { goods_id: 101, sku_info_list: [{ sku_id: null, price: 3990, multi_price: 2990 }] },
      { goods_id: 101, sku_info_list: [{ sku_id: '10001', price: 0, multi_price: 2990 }] },
      { goods_id: 101, sku_info_list: [{ sku_id: '10001', price: 3990, multi_price: -1 }] },
      { goods_id: 101, sku_info_list: [{ sku_id: '10001', price: 39.9, multi_price: 2990 }] },
      { goods_id: 101, market_price: 0, sku_info_list: [{ sku_id: '10001', price: 3990, multi_price: 2990 }] },
      { goods_id: 101, market_price: Number.MAX_SAFE_INTEGER + 1, sku_info_list: [{ sku_id: '10001', price: 3990, multi_price: 2990 }] },
    ];
    for (const params of invalidPayloads) {
      assert.throws(() => GOODS_UPDATE_PRICE.buildPayload(params), (error) => {
        assert.ok(error instanceof PddCliError);
        assert.equal(error.code, 'E_USAGE');
        assert.equal(error.exitCode, ExitCodes.USAGE);
        return true;
      });
    }
  });

  it('rejects bare, missing, or contradictory GOODS_UPDATE_PRICE counts with E_NETWORK', () => {
    const invalidResponses = [
      null,
      'invalid',
      { success: true },
      { success: true, result: {} },
      { success: true, fail_goods_num: 0 },
      { success: true, result: { fail_goods_num: 1 } },
      { success: true, success_goods_num: '1', fail_goods_num: 0 },
      { success: true, success_goods_num: -1, fail_goods_num: 2 },
      { success: true, success_goods_num: 0, fail_goods_num: 0 },
      { success: true, success_goods_num: 1, fail_goods_num: 1 },
      { success: true, success_goods_num: 2, fail_goods_num: 0 },
      { success: true, success_goods_num: 0, fail_goods_num: 1, fail_goods_list: 'not-array' },
      { success: true, success_goods_num: 1, fail_goods_num: 0, fail_goods_list: [{ goods_id: 101, fail_comment: 'err' }] },
      { success: true, success_goods_num: 0, fail_goods_num: 1, fail_goods_list: [null] },
    ];
    for (const raw of invalidResponses) {
      assert.throws(() => GOODS_UPDATE_PRICE.normalize(raw), (error) => {
        assert.ok(error instanceof PddCliError, JSON.stringify(raw));
        assert.equal(error.code, 'E_NETWORK', JSON.stringify(raw));
        assert.equal(error.exitCode, ExitCodes.NETWORK, JSON.stringify(raw));
        return true;
      });
    }
  });

  it('projects GOODS_UPDATE_PRICE fail_goods_list with strict allowlist and sanitizes fail_comment', () => {
    const raw = {
      success: true,
      errorCode: 0,
      result: {
        success_goods_num: 0,
        fail_goods_num: 1,
        fail_goods_list: [{
          goods_id: 101,
          fail_comment: '商品审核中\n\tauthorization=BearerSecret auth_token=abc123 联系 13800138000 https://example.com/p',
          price: 3990,
          multi_price: 2990,
          market_price: 5990,
          sku_info_list: [{ sku_id: '10001', price: 3990 }],
        }],
      },
    };
    const normalized = GOODS_UPDATE_PRICE.normalize(raw);
    assert.equal(normalized.success, false);
    assert.equal(normalized.fail_goods_list.length, 1);
    const [entry] = normalized.fail_goods_list;
    assert.deepEqual(Object.keys(entry).sort(), ['fail_comment', 'goods_id']);
    assert.equal(entry.goods_id, '101');
    assert.match(entry.fail_comment, /商品审核中/);
    assert.match(entry.fail_comment, /authorization=fp:[a-f0-9]{8}/);
    assert.match(entry.fail_comment, /auth_token=fp:[a-f0-9]{8}/);
    assert.match(entry.fail_comment, /联系 fp:[a-f0-9]{8} fp:[a-f0-9]{8}/);
    for (const secret of ['BearerSecret', 'abc123', '13800138000', 'https://example.com/p', '3990', '2990', '5990', '\n', '\t']) {
      assert.equal(entry.fail_comment.includes(secret), false, `must not contain ${secret}`);
    }

    const withInvalidId = GOODS_UPDATE_PRICE.normalize({
      success: true,
      success_goods_num: 0,
      fail_goods_num: 1,
      fail_goods_list: [{ goods_id: 'bad-id', fail_comment: 12345 }],
    });
    assert.deepEqual(withInvalidId.fail_goods_list, [{ goods_id: null, fail_comment: '' }]);

    const overlong = sanitizeFailComment(`错误${'甲'.repeat(250)}`);
    assert.equal(overlong.length, 200);
    assert.equal(overlong.endsWith('…'), true);
    assert.equal(sanitizeFailComment(null), '');

    const redactedCases = [
      ['Authorization: Bearer MY_REAL_SECRET_JWT', ['MY_REAL_SECRET_JWT']],
      ['authorization=Bearer MY_REAL_SECRET_JWT', ['MY_REAL_SECRET_JWT']],
      ['Authorization: Basic SECRET_BASIC', ['SECRET_BASIC']],
      ['anti_content=SECRET_AC', ['SECRET_AC']],
      ['token=SECRET_TOK', ['SECRET_TOK']],
      ['Cookie: sid=SECRET1; tk=SECRET2', ['SECRET1', 'SECRET2']],
      ['Set-Cookie: sid=SECRET3; tk=SECRET4; Path=/', ['SECRET3', 'SECRET4']],
      ['Bearer STANDALONE_JWT', ['STANDALONE_JWT']],
      ['Basic STANDALONE_BASIC', ['STANDALONE_BASIC']],
    ];
    for (const [input, secrets] of redactedCases) {
      const out = sanitizeFailComment(input);
      assert.match(out, /fp:[a-f0-9]{8}/, input);
      for (const secret of secrets) {
        assert.equal(out.includes(secret), false, `${input} must not leak ${secret}`);
      }
    }
    assert.equal(sanitizeFailComment('商品正在编辑或正在审核或审核失败，请单独操作'), '商品正在编辑或正在审核或审核失败，请单独操作');

    const idempotentSample = 'cookie=RAW_COOKIE authorization=AUTH_RAW auth_token=AT_RAW token=TOK_RAW phone=13800138000';
    const firstPass = sanitizeFailComment(idempotentSample);
    assert.equal(sanitizeFailComment(firstPass), firstPass);
    for (const secret of ['RAW_COOKIE', 'AUTH_RAW', 'AT_RAW', 'TOK_RAW', '13800138000']) {
      assert.equal(firstPass.includes(secret), false, `must not leak ${secret}`);
    }
    const cookieEdgeCases = [
      ['Cookie: fp:12345678; tk=SECRET', ['SECRET']],
      ['Cookie: fp:12345678 ; tk=SECRET', ['SECRET']],
      ['Cookie: sid=EXAMPLE; other=; ci=SYNTHETIC', ['EXAMPLE', 'SYNTHETIC']],
      ['Set-Cookie: sid=RAW; HttpOnly; session=SECRET', ['RAW', 'SECRET']],
      ['错误 {"Cookie":"sid=SYNTHETIC","Anti-Content":"SYNTHETIC"}', ['sid=SYNTHETIC', 'SYNTHETIC']],
      ['手机:+8613800138000', ['13800138000', '+8613800138000']],
      ['联系人 receiver=ExamplePerson address=ExampleRoad', ['ExamplePerson', 'ExampleRoad']],
    ];
    for (const [input, secrets] of cookieEdgeCases) {
      const sanitized = sanitizeFailComment(input);
      for (const secret of secrets) {
        assert.equal(sanitized.includes(secret), false, `${input} must not leak ${secret}`);
      }
      assert.match(sanitized, /fp:[a-f0-9]{8}/, input);
      assert.equal(sanitizeFailComment(sanitized), sanitized, input);
    }
    assert.equal(sanitizeFailComment('cookie=fp:12345678'), 'cookie=fp:12345678');
    assert.equal(sanitizeFailComment('Cookie: fp:12345678; note'), 'Cookie: fp:12345678; note');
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
