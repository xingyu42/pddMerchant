import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { all, get, run } from '../../src/infra/db.js';
import {
  DEFAULT_SOURCE_CACHE_TTL_MS,
  createSourceGoodsCache,
} from '../../src/services/goods-publish-source-cache.js';

function makeRawSource(overrides = {}) {
  return {
    goodsID: '123456',
    goodsName: 'Cached Cotton Tee',
    catID: 1003,
    catID1: 1001,
    catID2: 1002,
    catID3: 1003,
    price: '14.70',
    linePrice: '59',
    carousel: ['https://img.pddpic.com/carousel-1.jpg'],
    skuText: '颜色\n白色',
    properties: '',
    detailImgs: ['https://img.pddpic.com/detail-1.jpg'],
    skuDimensions: [{ name: '颜色', values: [{ id: '1', text: '白色' }] }],
    skus: [
      {
        skuID: 'sku-w',
        groupPrice: '14.70',
        normalPrice: '25.80',
        quantity: 5,
        thumbUrl: 'https://img.pddpic.com/white.jpg',
        specValues: { 颜色: '白色' },
      },
    ],
    goodsProperties: [{ name: '面料俗称', values: ['棉'], refPid: '101', referenceId: '1' }],
    _fiberFound: true,
    _url: 'https://mobile.yangkeduo.com/goods.html?goods_id=123456&uin=SECRET',
    ...overrides,
  };
}

describe('goods-publish-source-cache (SQLite + TTL persistence)', () => {
  it('writes flat whitelist projection to SQLite with cached_at/expires_at, reads back, and removes entries', async () => {
    let nowMs = Date.parse('2026-12-07T00:00:00.000Z');
    const cache = createSourceGoodsCache({ now: () => nowMs });

    assert.equal(DEFAULT_SOURCE_CACHE_TTL_MS, 259_200_000);
    assert.equal(await cache.read('123456'), null);
    assert.equal(await cache.remove('123456'), false);

    assert.equal(await cache.write('123456', makeRawSource()), true);
    const row = get('SELECT * FROM goods_publish_source_cache WHERE goods_id = ?', '123456');
    assert.equal(row.version, 4);
    assert.equal(row.cached_at, '2026-12-07T00:00:00.000Z');
    assert.equal(row.expires_at, '2026-12-10T00:00:00.000Z');

    const storedPayload = JSON.parse(row.payload_json);
    assert.equal(Object.hasOwn(storedPayload, 'version'), false);
    assert.equal(Object.hasOwn(storedPayload, 'cached_at'), false);
    assert.equal(Object.hasOwn(storedPayload, 'source'), false);
    assert.equal(storedPayload.goodsID, '123456');
    assert.equal(Object.hasOwn(storedPayload, '_fiberFound'), false);
    assert.equal(Object.hasOwn(storedPayload, '_url'), false);

    const loaded = await cache.read('123456');
    assert.equal(loaded.goodsID, '123456');
    assert.equal(loaded.sourceReferencePriceCents, 5900);
    assert.equal(loaded.skus[0].sourcePriceCents, 1470);

    assert.equal(await cache.remove('123456'), true);
    assert.equal(await cache.remove('123456'), false);
    assert.equal(get('SELECT * FROM goods_publish_source_cache WHERE goods_id = ?', '123456'), undefined);
  });

  it('expires entries at expires_at boundary, deletes stale rows on read, prunes expired rows on write, and refreshes TTL on overwrite', async () => {
    let nowMs = 1_000_000;
    const cache = createSourceGoodsCache({ ttlMs: 5_000, now: () => nowMs });

    await cache.write('111111', makeRawSource({ goodsID: '111111' }));
    nowMs += 4_999;
    assert.equal((await cache.read('111111'))?.goodsID, '111111');

    nowMs += 1;
    assert.equal(await cache.read('111111'), null);
    assert.equal(get('SELECT * FROM goods_publish_source_cache WHERE goods_id = ?', '111111'), undefined);

    await cache.write('222222', makeRawSource({ goodsID: '222222' }));
    nowMs += 2_000;
    await cache.write('333333', makeRawSource({ goodsID: '333333' }));
    nowMs += 3_000;
    await cache.write('444444', makeRawSource({ goodsID: '444444' }));

    const ids = all('SELECT goods_id FROM goods_publish_source_cache ORDER BY goods_id').map((row) => row.goods_id);
    assert.deepEqual(ids, ['333333', '444444']);

    nowMs += 1_000;
    await cache.write('333333', makeRawSource({ goodsID: '333333', goodsName: 'Refreshed Tee' }));
    const refreshed = get('SELECT cached_at, expires_at FROM goods_publish_source_cache WHERE goods_id = ?', '333333');
    assert.equal(refreshed.cached_at, new Date(nowMs).toISOString());
    assert.equal(refreshed.expires_at, new Date(nowMs + 5_000).toISOString());
    assert.equal((await cache.read('333333')).goodsName, 'Refreshed Tee');
  });

  it('rejects unsupported row versions, malformed JSON payloads, non-numeric keys, and invalid ttlMs', async () => {
    const cache = createSourceGoodsCache();
    const future = new Date(Date.now() + 60_000).toISOString();

    run(
      'INSERT INTO goods_publish_source_cache (goods_id, version, payload_json, cached_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      '123456',
      3,
      JSON.stringify({ version: 3, goods_id: '123456', source: makeRawSource() }),
      new Date().toISOString(),
      future,
    );
    await assert.rejects(cache.read('123456'), { code: 'E_SOURCE_CACHE_INVALID' });

    run('UPDATE goods_publish_source_cache SET version = 4, payload_json = ? WHERE goods_id = ?', '{bad-json', '123456');
    await assert.rejects(cache.read('123456'), { code: 'E_SOURCE_CACHE_INVALID' });
    await assert.rejects(cache.read('../bad'), { code: 'E_SOURCE_CACHE_KEY' });

    for (const badTtl of [0, -1, 1.5, Number.NaN, Infinity, '60000', null]) {
      assert.throws(() => createSourceGoodsCache({ ttlMs: badTtl }), { code: 'E_CONFIG_INVALID' });
    }
  });
});
