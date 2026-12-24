import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import {
  validateGoodsId, validateSkuId, validatePositiveYuanField, validatePriceUpdateInput,
  validateWriteValue, updateGoodsPrice, updateGoodsStock,
  updateGoodsStatus, updateGoodsTitle,
} from '../../src/services/goods.js';
import { PddCliError } from '../../src/infra/errors.js';
import { isUsageError } from '../helpers/error-matchers.js';

describe('public goods validation', () => {
  it.each([
    null, undefined, '', 0, -1, 1.5, NaN, Infinity, 'not-an-id',
    true, false, '01', '1e3', Number.MAX_SAFE_INTEGER + 1, '9007199254740992',
  ])('rejects invalid goods id %#', (value) => {
    assert.throws(() => validateGoodsId(value), isUsageError);
  });

  it('accepts numeric ids and valid boundary values', () => {
    assert.equal(validateGoodsId('1001'), 1001);
    assert.equal(validateGoodsId(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
    assert.equal(validateGoodsId('9007199254740991'), 9007199254740991);
    assert.equal(validateWriteValue('price_yuan', '0.01'), 1);
    assert.equal(validateWriteValue('price_yuan', '29.9'), 2990);
    assert.equal(validateWriteValue('price_yuan', 29.9), 2990);
    assert.equal(validateWriteValue('stock', 0), 0);
    assert.equal(validateWriteValue('status', 'offline'), 'offline');
    assert.equal(validateWriteValue('status', 'onsale'), 'onsale');
    assert.equal(validateWriteValue('title', '  x  '), 'x');
    assert.equal(validateWriteValue('title', 'x'.repeat(120)), 'x'.repeat(120));
  });

  it('validates sku_id strictly as positive integer string and optionally allows safe integer numbers', () => {
    assert.equal(validateSkuId('90071992547409999'), '90071992547409999');
    assert.equal(validateSkuId(' 10001 '), '10001');
    assert.throws(() => validateSkuId(10001), isUsageError);
    assert.equal(validateSkuId(10001, { allowNumber: true }), '10001');
    assert.throws(
      () => validateSkuId(9007199254740992, { allowNumber: true }),
      (err) => {
        assert.match(err.hint, /字符串/);
        return isUsageError(err);
      },
    );
    for (const bad of ['', '0', '01', 'abc', '-1', 0, -5, 1.5, null, undefined, true]) {
      assert.throws(() => validateSkuId(bad, { allowNumber: true }), isUsageError);
    }
  });

  it('validates positive yuan fields and unified price update input', () => {
    assert.equal(validatePositiveYuanField('price_yuan', '12.34'), 1234);
    assert.throws(
      () => validatePositiveYuanField('single_price_yuan', '0'),
      (err) => {
        assert.match(err.message, /single_price_yuan/);
        return isUsageError(err);
      },
    );

    const exactSpread = validatePriceUpdateInput({
      goodsId: '1001',
      skus: [
        { sku_id: '10001', price_yuan: '29.9', single_price_yuan: '30.9' },
        { sku_id: '90071992547409999', price_yuan: 40, single_price_yuan: 45 },
      ],
      marketPriceYuan: '45.01',
    });
    assert.deepEqual(exactSpread, {
      goods_id: 1001,
      skus: [
        { sku_id: '10001', group_fen: 2990, single_fen: 3090 },
        { sku_id: '90071992547409999', group_fen: 4000, single_fen: 4500 },
      ],
      market_fen: 4501,
    });

    const omittedMarket = validatePriceUpdateInput({
      goodsId: 1001,
      skus: [{ sku_id: '10001', price_yuan: '10', single_price_yuan: '11' }],
      marketPriceYuan: null,
    });
    assert.equal(omittedMarket.market_fen, null);

    const invalidPlans = [
      { goodsId: 1001, skus: [] },
      { goodsId: 1001, skus: [{ sku_id: '10001', price_yuan: '29.9', single_price_yuan: '30.89' }] },
      { goodsId: 1001, skus: [
        { sku_id: '10001', price_yuan: '10', single_price_yuan: '12' },
        { sku_id: '10001', price_yuan: '11', single_price_yuan: '13' },
      ] },
      { goodsId: 1001, skus: [
        { sku_id: '10001', price_yuan: '10', single_price_yuan: '12' },
        { sku_id: '10002', price_yuan: '20', single_price_yuan: '25' },
      ], marketPriceYuan: '25' },
      { goodsId: 1001, skus: [{ sku_id: '10001', price_yuan: '10', single_price_yuan: '12' }], marketPriceYuan: '' },
    ];
    for (const input of invalidPlans) {
      assert.throws(() => validatePriceUpdateInput(input), isUsageError);
    }
  });

  it.each([
    ['price_yuan', 0], ['price_yuan', '0.00'], ['price_yuan', -1], ['price_yuan', '29.999'], ['price_yuan', Infinity],
    ['price_yuan', null], ['price_yuan', '1e3'], ['price', 2999],
    ['stock', -1], ['stock', 0.5], ['stock', NaN],
    ['status', 'paused'], ['title', '  '], ['title', 'x'.repeat(121)], ['unknown', 1],
  ])('rejects invalid %s value %#', (field, value) => {
    assert.throws(() => validateWriteValue(field, value), isUsageError);
  });
});

describe('goods service external write boundary', () => {
  const validPriceSpec = {
    skus: [{ sku_id: '10001', price_yuan: '29.99', single_price_yuan: '39.99' }],
    market_price_yuan: '49.99',
  };

  it.each([
    ['price', updateGoodsPrice, validPriceSpec, {
      goods_id: 1001,
      market_price: 4999,
      sku_info_list: [{ sku_id: '10001', price: 3999, multi_price: 2999 }],
    }],
    ['stock', updateGoodsStock, 0, { goods_id: 1001, quantity: 0, sku_id: 'sku-synthetic' }],
    ['status', updateGoodsStatus, 'offline', { goods_id: 1001, status: 'offline' }],
    ['title', updateGoodsTitle, '  Synthetic  ', { goods_id: 1001, title: 'Synthetic' }],
  ])('sends normalized %s with identity intact', async (field, update, value, expected) => {
    const data = { accepted: true, receipt: `synthetic-${field}` };
    const execute = vi.fn(async () => ({ data }));
    const page = {};
    const signal = new AbortController().signal;
    const result = await update(page, '1001', value, { client: { execute }, config: { skuId: 'sku-synthetic' }, signal });
    assert.deepEqual(result, data);
    assert.equal(execute.mock.calls.length, 1);
    const [spec, params, context] = execute.mock.calls[0];
    assert.equal(spec.name, `goods.update.${field}`);
    assert.deepEqual(params, expected);
    assert.equal(context.page, page);
    assert.equal(context.signal, signal);
  });

  it('never falls back to ctx.config.skuId in updateGoodsPrice', async () => {
    const execute = vi.fn();
    await assert.rejects(
      updateGoodsPrice({}, 1001, { skus: [{ price_yuan: '29.9', single_price_yuan: '39.9' }] }, {
        client: { execute },
        config: { skuId: '10001' },
      }),
      isUsageError,
    );
    assert.equal(execute.mock.calls.length, 0);
  });

  it.each([
    ['price', updateGoodsPrice, { skus: [{ sku_id: '10001', price_yuan: 0, single_price_yuan: 10 }] }, validPriceSpec],
    ['stock', updateGoodsStock, -1, 0],
    ['status', updateGoodsStatus, 'invalid', 'offline'],
    ['title', updateGoodsTitle, '', 'Synthetic'],
  ])('does not send invalid %s or invalid identity', async (_field, update, badValue, validValue) => {
    const execute = vi.fn();
    const ctx = { client: { execute } };
    await assert.rejects(update({}, 1001, badValue, ctx), isUsageError);
    await assert.rejects(update({}, 0, validValue, ctx), isUsageError);
    assert.equal(execute.mock.calls.length, 0);
  });

  it('propagates a mapped endpoint failure without replacing its category', async () => {
    const error = new PddCliError({ code: 'E_RATE_LIMIT', message: 'synthetic limit', exitCode: 4 });
    const execute = vi.fn(async () => { throw error; });
    await assert.rejects(updateGoodsStock({}, 1001, 0, { client: { execute } }), (actual) => actual === error);
    assert.equal(execute.mock.calls.length, 1);
  });
});
