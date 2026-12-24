import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { runCli, runCliAsync } from '../helpers/isolated-cli.js';
import { assertRedacted } from '../helpers/envelope-assertions.js';
import { ORDER_DETAIL_VIEW_FIELDS } from '../../src/services/views/order.js';
import {
  createFactFixtures, createUpstreamGoods, createUpstreamOrder, createUpstreamOrderDetail, SYNTHETIC_PII_VALUES,
} from '../fixtures/test-data.js';

const PII_KEY = /receive_|receiver|mobile|phone|addr|nickname|contact/i;

function collectKeys(value, keys = []) {
  if (Array.isArray(value)) value.forEach((item) => collectKeys(item, keys));
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      keys.push(key);
      collectKeys(child, keys);
    }
  }
  return keys;
}

describe('offline CLI envelopes and process exits', () => {
  it('routes the requested order page and emits one successful JSON envelope', () => {
    const { status, envelope } = runCli(['orders', 'list', '--page', '2'], { fixtures: {
      'endpoints/orders.list.json': { success: true, result: { totalItemNum: 2, pageItems: [createUpstreamOrder({ order_sn: 'SYN-PAGE-1' })] } },
      'endpoints/orders.list.page2.json': { success: true, result: { totalItemNum: 2, pageItems: [createUpstreamOrder({ order_sn: 'SYN-PAGE-2' })] } },
    } });
    assert.equal(status, 0);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.command, 'orders.list');
    assert.equal(envelope.error, null);
    assert.equal(envelope.data.total, 2);
    assert.deepEqual(envelope.data.items.map((order) => order.order_sn), ['SYN-PAGE-2']);
    assert.equal(envelope.data.mall_id, '900001');
    assert.deepEqual(envelope.data.headline, ['近 7 天全部订单共 2 单，第 2 页 1 单', '第 2 页状态：已发货，待收货 1 单']);
  });

  it('filters orders by --status and --goods-id and labels both in the headline', () => {
    const { status, envelope } = runCli(['orders', 'list', '--status', 'pending_ship'], { fixtures: {
      'endpoints/orders.list.json': { success: true, result: { totalItemNum: 1, pageItems: [createUpstreamOrder({ order_status_str: '待发货', shipping_time: 0 })] } },
    } });
    assert.equal(status, 0);
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.data.headline, ['近 7 天待发货订单共 1 单，本页 1 单', '本页状态：待发货 1 单']);

    const refundedByGoods = runCli(['orders', 'list', '--status', 'refunded', '--goods-id', '90071992547409999'], { fixtures: {
      'endpoints/orders.list.json': { success: true, result: { totalItemNum: 1, pageItems: [createUpstreamOrder({ order_status_str: '已发货，退款成功', after_sales_status: 5 })] } },
    } });
    assert.equal(refundedByGoods.status, 0);
    assert.equal(refundedByGoods.envelope.ok, true);
    assert.deepEqual(refundedByGoods.envelope.data.headline, [
      '商品 90071992547409999 近 7 天退款成功订单共 1 单，本页 1 单',
      '本页状态：已发货，退款成功 1 单',
    ]);

    const badGoodsId = runCli(['orders', 'list', '--goods-id', '0']);
    assert.equal(badGoodsId.status, 2);
    assert.equal(badGoodsId.envelope.command, 'orders.list');
    assert.equal(badGoodsId.envelope.error.code, 'E_USAGE');
  });

  it('labels refunded and in-progress after-sales orders in the default list', () => {
    const { status, envelope } = runCli(['orders', 'list'], { fixtures: {
      'endpoints/orders.list.json': { success: true, result: { totalItemNum: 2, pageItems: [
        createUpstreamOrder({ order_sn: 'SYN-REFUND', order_status_str: '已发货，退款成功', after_sales_status: 5 }),
        createUpstreamOrder({ order_sn: 'SYN-AS', after_sales_status: 10 }),
      ] } },
    } });
    assert.equal(status, 0);
    assert.deepEqual(envelope.data.items.map((order) => order.after_sales_status), ['退款成功', '售后处理中']);
  });

  it('rejects an unknown --status with usage exit 2 before any endpoint call', () => {
    const { status, envelope } = runCli(['orders', 'list', '--status', 'bogus']);
    assert.equal(status, 2);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'E_USAGE');
    assert.equal(envelope.data, null);
  });

  it('preserves an actual empty order result', () => {
    const { status, envelope } = runCli(['orders', 'list'], { fixtures: {
      'endpoints/orders.list.json': { success: true, result: { totalItemNum: 0, pageItems: [] } },
    } });
    assert.equal(status, 0);
    assert.equal(envelope.data.total, 0);
    assert.deepEqual(envelope.data.items, []);
    assert.deepEqual(envelope.data.headline, ['近 7 天无订单']);
  });

  it('emits order list facts in domain units without upstream fields, timestamps, fen or PII', () => {
    const { status, stdout, envelope } = runCli(['orders', 'list'], { fixtures: createFactFixtures() });
    assert.equal(status, 0);
    const [order] = envelope.data.items;
    assert.equal(order.status, '已发货，待收货');
    assert.equal(order.paid_amount_yuan, 23.5);
    assert.equal(order.unit_price_yuan, 12.5);
    assert.equal(order.ordered_at, '2023-11-15 06:13:20');
    assert.equal(order.province, 'SYN-PROVINCE');
    assert.equal(order.city, 'SYN-CITY');
    assert.equal(order.district, 'SYN-DISTRICT');
    for (const token of ['orderStatus', '"order_status"', 'pageItems', 'order_status_str', '2350', '1250']) {
      assert.equal(stdout.includes(token), false, `stdout must not contain ${token}`);
    }
    assert.doesNotMatch(stdout, /\b1[6-9]\d{8}\b/, 'stdout must not contain unix timestamps');
    assert.deepEqual(collectKeys(envelope.data).filter((key) => PII_KEY.test(key)), []);
    assertRedacted(stdout, SYNTHETIC_PII_VALUES);
  });

  it('emits null region names when upstream omits them or sends empty strings', () => {
    const { province_name: _p, city_name: _c, district_name: _d, ...withoutRegion } = createUpstreamOrder();
    const { status, envelope } = runCli(['orders', 'list'], { fixtures: {
      'endpoints/orders.list.json': { success: true, result: { totalItemNum: 2, pageItems: [
        { ...withoutRegion, order_sn: 'SYN-NO-REGION' },
        createUpstreamOrder({ order_sn: 'SYN-EMPTY-REGION', province_name: '', city_name: '', district_name: '' }),
      ] } },
    } });
    assert.equal(status, 0);
    assert.equal(envelope.data.items.length, 2);
    for (const order of envelope.data.items) {
      assert.deepEqual([order.province, order.city, order.district], [null, null, null], order.order_sn);
    }
  });

  it('keeps order output unchanged when upstream injects address-like fields', () => {
    const {
      consumerAddress: _a, refundAddressInfo: _r, deliveryManPhone: _m, receive_name: _n, receive_mobile: _p, ...plain
    } = createUpstreamOrder();
    const injected = {
      consumerAddress: 'SYN-INJECTED-ADDR', refundAddressInfo: { address: 'SYN-INJECTED-REFUND' },
      deliveryManPhone: 'SYN-INJECTED-PHONE', receive_name: 'SYN-INJECTED-NAME', receive_mobile: 'SYN-INJECTED-MOBILE',
    };
    const { status, stdout, envelope } = runCli(['orders', 'list'], { fixtures: {
      'endpoints/orders.list.json': { success: true, result: { totalItemNum: 2, pageItems: [plain, { ...plain, ...injected }] } },
    } });
    assert.equal(status, 0);
    const [bare, noisy] = envelope.data.items;
    assert.deepEqual(noisy, bare);
    assertRedacted(stdout, ['SYN-INJECTED-ADDR', 'SYN-INJECTED-REFUND', 'SYN-INJECTED-PHONE', 'SYN-INJECTED-NAME', 'SYN-INJECTED-MOBILE']);
  });

  it('returns usage exit 2 for missing required order identity', () => {
    const { status, envelope } = runCli(['orders', 'detail']);
    assert.equal(status, 2);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'E_USAGE');
    assert.equal(envelope.data, null);
  });

  it('returns auth exit 3 before trying to load an endpoint fixture', () => {
    const { status, envelope } = runCli(['orders', 'list'], { authInvalid: true });
    assert.equal(status, 3);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'E_AUTH_EXPIRED');
    assert.equal(envelope.data, null);
  });

  it.each([
    { code: 'E_RATE_LIMIT', exit: 4 },
    { code: 'E_NETWORK', exit: 5 },
    { code: 'E_BUSINESS', exit: 6 },
  ])('preserves $code from the endpoint boundary through process exit', ({ code, exit }) => {
    const { status, envelope } = runCli(['orders', 'list'], { fixtures: {
      'endpoints/orders.list.json': {
        __throws: true, __error: { code, exitCode: exit, message: 'Synthetic endpoint failure' },
      },
    } });
    assert.equal(status, exit);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.command, 'orders.list');
    assert.equal(envelope.error.code, code);
    assert.equal(envelope.error.message, 'Synthetic endpoint failure');
    assert.equal(envelope.data, null);
  });

  it('projects order detail onto the view whitelist, dropping PII, secrets and raw data', () => {
    const { status, stdout, envelope } = runCli(['orders', 'detail', '--sn', 'SYN-DETAIL'], { fixtures: {
      'endpoints/orders.detail.json': { success: true, result: {
        ...createUpstreamOrderDetail(), receiver_phone: 'SYNTHETIC-PHONE', authorization: 'SYNTHETIC-AUTH',
        raw: { hidden: 'SYNTHETIC-RAW' },
      } },
    } });
    assert.equal(status, 0);
    assert.deepEqual(Object.keys(envelope.data.order).sort(), [...ORDER_DETAIL_VIEW_FIELDS].sort());
    assert.equal(envelope.data.order.order_sn, 'SYN-DETAIL');
    assert.equal(envelope.data.order.paid_at, '2023-11-15 06:14:20');
    assert.equal(envelope.data.order.province, 'SYN-PROVINCE');
    assert.equal(envelope.data.order.city, 'SYN-CITY');
    assert.equal(envelope.data.order.district, 'SYN-DISTRICT');
    assert.equal(envelope.data.headline[0], '订单 SYN-DETAIL：已发货，待收货');
    assert.deepEqual(collectKeys(envelope.data).filter((key) => PII_KEY.test(key)), []);
    assertRedacted(stdout, [...SYNTHETIC_PII_VALUES, 'SYNTHETIC-PHONE', 'SYNTHETIC-AUTH', 'SYNTHETIC-RAW']);
  });

  it('applies the same redaction and raw stripping to error details', () => {
    const { status, stdout, envelope } = runCli(['orders', 'list'], { fixtures: {
      'endpoints/orders.list.json': { __throws: true, __error: {
        code: 'E_BUSINESS', exitCode: 6, message: 'Synthetic rejection', detail: {
          reason: 'synthetic', authorization: 'SYNTHETIC-ERROR-AUTH',
          nested: { receiver_phone: 'SYNTHETIC-ERROR-PHONE', raw: { hidden: 'SYNTHETIC-ERROR-RAW' } },
        },
      } },
    } });
    assert.equal(status, 6);
    assert.equal(envelope.error.detail.reason, 'synthetic');
    assert.match(envelope.error.detail.authorization, /^fp:[a-f0-9]{8}$/);
    assert.match(envelope.error.detail.nested.receiver_phone, /^fp:[a-f0-9]{8}$/);
    assert.equal(Object.hasOwn(envelope.error.detail.nested, 'raw'), false);
    assertRedacted(stdout, ['SYNTHETIC-ERROR-AUTH', 'SYNTHETIC-ERROR-PHONE', 'SYNTHETIC-ERROR-RAW']);
  });

  it('emits upstream goods id, catalog base fields and yuan price ranges in the list envelope data', () => {
    const goods = { success: true, result: {
      total: 1,
      goods_list: [{
        ...createUpstreamGoods({
          goods_id: undefined,
          shipment_limit_second: 172800,
          two_pieces_discount: 95,
          unknown_field: 'SYN-NOISE',
        }),
        id: 673183509913,
      }],
    } };
    const { status, stdout, envelope } = runCli(['goods', 'list'], { fixtures: {
      'endpoints/goods.list.json': goods,
    } });
    assert.equal(status, 0);
    assert.equal(envelope.command, 'goods.list');
    assert.equal(envelope.meta.xhr_count, 1);
    assert.equal(envelope.data.total, 1);
    assert.equal(envelope.data.mall_id, '900001');
    assert.equal(Object.hasOwn(envelope.meta, 'total'), false);
    assert.equal(Object.hasOwn(envelope.meta, 'mall'), false);
    assert.equal(Object.hasOwn(envelope.data.items[0], 'skus'), false);
    assert.deepEqual(envelope.data.items, [{
      goods_id: '673183509913', goods_name: 'Tea', quantity: 10,
      price_min_yuan: 12.9, price_max_yuan: 16.9, single_price_min_yuan: 15.9, single_price_max_yuan: 19.9,
      promotion: { name: 'Synthetic 限时折扣', price_min_yuan: 11.9, price_max_yuan: 15.9 },
      out_goods_sn: 'SYN-OUT',
      origin_price_min_yuan: 14.9, origin_price_max_yuan: 18.9,
      sold_quantity: 3, sold_quantity_30d: 1, fav_count: 5,
      cost_template_id: '3001',
      created_at: '2023-11-15 06:13:20', updated_at: '2023-11-16 06:13:20',
    }]);
    assert.deepEqual(envelope.data.headline, ['在售商品共 1 件，本页 1 件']);
    for (const token of [
      'sku_group_price', 'origin_sku_group_price', 'activity_id', 'thumb_url', '1290',
      'shipment_limit_second', 'two_pieces_discount', 'SYN-NOISE',
    ]) {
      assert.equal(stdout.includes(token), false, `stdout must not contain ${token}`);
    }
  });

  it('normalizes zero counts, empty codes, unbound template sentinels and zero timestamps in goods list', () => {
    const goods = { success: true, result: {
      total: 1,
      goods_list: [createUpstreamGoods({
        out_goods_sn: '',
        sold_quantity: 0,
        sold_quantity_for_thirty_days: -1,
        fav_cnt: 0,
        costTemplateId: 0,
        created_at: 0,
        updated_at: null,
      })],
    } };
    const { status, envelope } = runCli(['goods', 'list'], { fixtures: {
      'endpoints/goods.list.json': goods,
    } });
    assert.equal(status, 0);
    const [item] = envelope.data.items;
    assert.equal(item.out_goods_sn, null);
    assert.equal(item.sold_quantity, 0);
    assert.equal(item.sold_quantity_30d, null);
    assert.equal(item.fav_count, 0);
    assert.equal(item.cost_template_id, null);
    assert.equal(item.created_at, null);
    assert.equal(item.updated_at, null);
  });

  it('rejects the removed cents price option, missing price fields, unsafe IDs, and invalid yuan prices with usage exit 2', async () => {
    const priceCases = [
      ['--goods-id', '1', '--sku-id', '10001', '--price', '2999', '--single-price-yuan', '39.9'],
      ['--goods-id', '1', '--price-yuan', '29.9', '--single-price-yuan', '39.9'],
      ['--goods-id', '1', '--sku-id', '10001', '--price-yuan', '29.9'],
      ['--goods-id', '1', '--sku-id', '10001', '--price-yuan', '29.9', '--single-price-yuan', '30.89'],
      ['--goods-id', '9007199254740992', '--sku-id', '10001', '--price-yuan', '29.9', '--single-price-yuan', '39.9'],
    ];
    const changes = JSON.stringify([{ goods_id: 1, field: 'price', value: 2999 }]);
    const [priceResults, batch, unsafeBatch, missingSkuBatch] = await Promise.all([
      Promise.all(priceCases.map((args) => runCliAsync(['goods', 'update', 'price', ...args, '--confirm']))),
      runCliAsync(['goods', 'update', 'batch', '--changes', changes, '--confirm']),
      runCliAsync([
        'goods', 'update', 'batch', '--confirm',
        '--changes', '[{"goods_id":101,"field":"price_yuan","value":19.99,"sku_id":90071992547409999,"single_price_yuan":29.99}]',
      ]),
      runCliAsync([
        '--consumer-account', '13800138000',
        'goods', 'update', 'batch',
        '--changes', '[{"goods_id":1,"field":"price_yuan","value":12}]',
      ]),
    ]);
    for (let index = 0; index < priceCases.length; index += 1) {
      const { status, envelope } = priceResults[index];
      assert.equal(status, 2, priceCases[index].join(' '));
      assert.equal(envelope.error.code, 'E_USAGE');
      assert.equal(envelope.meta.xhr_count, 0);
    }
    assert.equal(batch.status, 2);
    assert.match(batch.envelope.error.hint, /price_yuan/);

    assert.equal(unsafeBatch.status, 2);
    assert.equal(unsafeBatch.envelope.error.code, 'E_USAGE');
    assert.equal(unsafeBatch.envelope.meta.xhr_count, 0);

    assert.equal(missingSkuBatch.status, 2);
    assert.equal(missingSkuBatch.envelope.command, 'goods.update.batch');
    assert.equal(missingSkuBatch.envelope.error.code, 'E_USAGE');
    assert.equal(missingSkuBatch.envelope.error.detail.commander_code, 'commander.invalidArgument');
    assert.equal('argv' in missingSkuBatch.envelope.error.detail, false);
    assert.match(missingSkuBatch.envelope.error.hint, /sku_id/);
    assert.equal(missingSkuBatch.stdout.includes('13800138000'), false);
    assert.equal(missingSkuBatch.stderr.includes('13800138000'), false);
  });

  it('plans a price change in yuan without any write fixture or confirmation', () => {
    const { status, envelope } = runCli([
      'goods', 'update', 'price', '--goods-id', '101', '--sku-id', '10001',
      '--price-yuan', '19.99', '--single-price-yuan', '29.99', '--market-price-yuan', '49.99',
    ]);
    assert.equal(status, 0);
    assert.deepEqual(envelope.data, {
      headline: ['预演：商品 101（SKU 10001） 价格将改为拼单 19.99 元 / 单买 29.99 元（参考价 49.99 元），未提交'],
      goods_id: '101', field: 'price_yuan', value: 19.99,
      price_yuan: 19.99, single_price_yuan: 29.99, market_price_yuan: 49.99,
      sku_id: '10001', dry_run: true, mall_id: '900001',
    });
    assert.equal(envelope.meta.xhr_count, 0);
  });

  it('routes --confirm through the write service and normalizes its receipt', () => {
    const { status, envelope } = runCli([
      'goods', 'update', 'price', '--goods-id', '101', '--sku-id', '10001',
      '--price-yuan', '29.9', '--single-price-yuan', '39.9', '--confirm',
    ], { fixtures: {
      'endpoints/goods.update.price.json': { success: true, success_goods_num: 1, fail_goods_num: 0 },
    } });
    assert.equal(status, 0);
    assert.equal(envelope.data.dry_run, false);
    assert.equal(envelope.data.value, 29.9);
    assert.equal(envelope.data.single_price_yuan, 39.9);
    assert.deepEqual(envelope.data.result, { success: true, failed_count: 0 });
    assert.deepEqual(envelope.data.headline, [
      '已提交：商品 101（SKU 10001） 价格改为拼单 29.90 元 / 单买 39.90 元',
      '提交已受理，价格变更可能需要平台审核后生效；审核期间同一商品暂不能重复改价',
    ]);
    assert.equal(envelope.meta.xhr_count, 1);
  });

  it('exits 6 with E_BUSINESS and xhr_count 1 when a single price write returns fail_goods_num', () => {
    const { status, stdout, envelope } = runCli([
      'goods', 'update', 'price', '--goods-id', '101', '--sku-id', '10001',
      '--price-yuan', '29.9', '--single-price-yuan', '39.9', '--confirm',
    ], { fixtures: {
      'endpoints/goods.update.price.json': {
        success: true,
        errorCode: 0,
        result: {
          success_goods_num: 0,
          fail_goods_num: 1,
          fail_goods_list: [{ goods_id: 101, fail_comment: '审核中 13800138000', price: 3990, multi_price: 2990 }],
        },
      },
    } });
    assert.equal(status, 6);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'E_BUSINESS');
    assert.equal(envelope.meta.xhr_count, 1);
    assert.match(envelope.error.message, /审核中/);
    assertRedacted(stdout, ['13800138000', '3990', '2990']);
  });

  it('counts a nonzero stock failure receipt and continues with the next batch item', () => {
    const changes = [
      { goods_id: 102, field: 'stock', value: 17 },
      { goods_id: 101, field: 'price_yuan', value: 19.99, sku_id: '10001', single_price_yuan: 29.99 },
    ];
    const { status, envelope } = runCli(['goods', 'update', 'batch', '--changes', JSON.stringify(changes), '--confirm'], { fixtures: {
      'endpoints/goods.update.stock.json': { success: true, errorCode: 0, result: { fail_goods_num: 1 } },
      'endpoints/goods.update.price.json': { success: true, success_goods_num: 1, fail_goods_num: 0 },
    } });
    assert.equal(status, 7);
    assert.equal(envelope.data.succeeded, 1);
    assert.equal(envelope.data.failed, 1);
    assert.deepEqual(envelope.data.results, [
      { goods_id: '102', field: 'stock', ok: false, error_code: 'E_BUSINESS', message: '平台返回 1 个商品修改失败' },
      { goods_id: '101', field: 'price_yuan', ok: true },
    ]);
    assert.deepEqual(envelope.data.headline, [
      '已提交 2 项商品修改：成功 1 项，失败 1 项',
      '提交已受理，价格变更可能需要平台审核后生效；审核期间同一商品暂不能重复改价',
    ]);
    assert.equal(envelope.meta.xhr_count, 2);
  });

  it('returns actual process exit 7 while preserving per-item partial batch results and merged xhr_count', () => {
    const changes = [
      { goods_id: 101, field: 'price_yuan', value: 19.99, sku_id: '10001', single_price_yuan: 29.99 },
      { goods_id: 102, field: 'stock', value: 0 },
      { goods_id: 101, field: 'price_yuan', value: 21.99, sku_id: '10002', single_price_yuan: 31.99 },
      { goods_id: 103, field: 'title', value: 'Synthetic Cup' },
    ];
    const { status, envelope } = runCli(['goods', 'update', 'batch', '--changes', JSON.stringify(changes), '--confirm'], { fixtures: {
      'endpoints/goods.update.price.json': { success: true, success_goods_num: 1, fail_goods_num: 0 },
      'endpoints/goods.update.stock.json': { __throws: true, __error: { code: 'E_BUSINESS', exitCode: 6, message: 'Synthetic stock rejection' } },
      'endpoints/goods.update.title.json': { success: true },
    } });
    assert.equal(status, 7);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.command, 'goods.update.batch');
    assert.equal(envelope.meta.xhr_count, 3);
    assert.equal(envelope.data.succeeded, 3);
    assert.equal(envelope.data.failed, 1);
    assert.deepEqual(envelope.data.results, [
      { goods_id: '101', field: 'price_yuan', ok: true },
      { goods_id: '102', field: 'stock', ok: false, error_code: 'E_BUSINESS', message: 'Synthetic stock rejection' },
      { goods_id: '101', field: 'price_yuan', ok: true },
      { goods_id: '103', field: 'title', ok: true },
    ]);
  });
});
