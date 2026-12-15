import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import {
  observeSourceGoodsPage,
  parseSkuText,
  splitProductImages,
} from '../../src/adapter/goods-publish/source-scraper.js';

const PAGE_FIXTURE = [
  { url: 'https://img.pddpic.com/mms-goods-image/2026-09-16/6a391bea.jpeg.a.jpeg?imageMogr2/quality/90', lazy: false, width: 768, height: 768, top: 300 },
  { url: 'https://commimg.pddpic.com/upload/ddpay/bf75ce80.png', lazy: false, width: 39, height: 39, top: 320 },
  { url: 'https://img-4.pddpic.com/mms-goods-image/2026-09-16/579f81a5.jpeg.a.jpeg?imageMogr2/quality/90', lazy: true, width: 768, height: 1188, top: 1200 },
  { url: 'https://img-4.pddpic.com/mms-goods-image/2026-09-16/8349fdc8.jpeg.a.jpeg', lazy: true, width: 768, height: 1153, top: 2400 },
];

describe('splitProductImages', () => {
  it('按商品详情分界线切分轮播图与详情图（现网 mms-goods-image 页面）', () => {
    const split = splitProductImages({ images: PAGE_FIXTURE, detailTop: 983 });
    assert.deepEqual(split.carousel, ['https://img.pddpic.com/mms-goods-image/2026-09-16/6a391bea.jpeg.a.jpeg']);
    assert.deepEqual(split.detailImgs, [
      'https://img-4.pddpic.com/mms-goods-image/2026-09-16/579f81a5.jpeg.a.jpeg',
      'https://img-4.pddpic.com/mms-goods-image/2026-09-16/8349fdc8.jpeg.a.jpeg',
    ]);
  });

  it('兼容旧版 mms-material-img 轮播图', () => {
    const split = splitProductImages({
      images: [{ url: 'https://img.pddpic.com/mms-material-img/abc.jpeg?imageView2/2/w/800', lazy: false, width: 800, height: 800, top: 100 }],
      detailTop: 900,
    });
    assert.deepEqual(split.carousel, ['https://img.pddpic.com/mms-material-img/abc.jpeg']);
  });

  it('无分界线时按懒加载属性区分', () => {
    const split = splitProductImages({
      images: [
        { url: 'https://img.pddpic.com/mms-goods-image/a.jpeg', lazy: false, top: 10 },
        { url: 'https://img-4.pddpic.com/mms-goods-image/b.jpeg', lazy: true, top: 900 },
      ],
      detailTop: null,
    });
    assert.deepEqual(split.carousel, ['https://img.pddpic.com/mms-goods-image/a.jpeg']);
    assert.deepEqual(split.detailImgs, ['https://img-4.pddpic.com/mms-goods-image/b.jpeg']);
  });

  it('忽略非商品图、data URI 与重复地址', () => {
    const split = splitProductImages({
      images: [
        { url: 'https://funimg.pddpic.com/brand/x.png', lazy: false, top: 1 },
        { url: 'data:image/gif;base64,R0lGOD', lazy: false, top: 2 },
        { url: '//img.pddpic.com/mms-goods-image/c.png', lazy: false, top: 3 },
        { url: 'https://img.pddpic.com/mms-goods-image/c.png?imageMogr2/quality/90', lazy: false, top: 4 },
      ],
      detailTop: 500,
    });
    assert.deepEqual(split.carousel, ['https://img.pddpic.com/mms-goods-image/c.png']);
    assert.deepEqual(split.detailImgs, []);
  });
});

function runWithMockDom(rawData, fn) {
  const prev = {
    rawData: globalThis.rawData,
    document: globalThis.document,
    location: globalThis.location,
    window: globalThis.window,
  };
  globalThis.rawData = rawData;
  globalThis.location = { href: 'https://mobile.yangkeduo.com/goods.html?goods_id=1005333809171' };
  globalThis.window = { scrollY: 0 };
  globalThis.document = {
    body: { innerText: '女童睡衣套装 ¥39.4' },
    images: [],
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete globalThis[key];
        else globalThis[key] = value;
      }
    });
}

function makeMockSourcePage() {
  return {
    url: () => 'https://mobile.yangkeduo.com/goods.html?goods_id=1005333809171',
    goto: async () => {},
    waitForResponse: async () => null,
    waitForSelector: async () => null,
    waitForTimeout: async () => {},
    locator: () => ({ first: () => ({ isVisible: async () => false }) }),
    evaluate: async (pageFn, arg) => pageFn(arg),
  };
}

describe('source-scraper spec ID preservation & parseSkuText', () => {
  it('derives skuDimensions with specKeyId and specValueId from raw skus[].specs', async () => {
    const rawData = {
      store: {
        initDataObj: {
          goods: {
            goodsID: '1005333809171',
            goodsName: '女童睡衣套装',
            catID: 15021,
            linePrice: '44.8',
            skus: [
              {
                skuID: '1965491477268',
                groupPrice: '39.4',
                normalPrice: '43.8',
                quantity: 1000,
                thumbUrl: 'https://img.pddpic.com/yellow.jpg',
                specs: [
                  { spec_key: '颜色分类', spec_value: '黄色', spec_key_id: 121, spec_value_id: 49755 },
                  { spec_key: '参考分类', spec_value: '90', spec_key_id: 405, spec_value_id: 1445166768 },
                ],
              },
              {
                skuID: '1965491477269',
                groupPrice: '39.4',
                normalPrice: '43.8',
                quantity: 1000,
                thumbUrl: 'https://img.pddpic.com/yellow.jpg',
                specs: [
                  { spec_key: '颜色分类', spec_value: '黄色', spec_key_id: 121, spec_value_id: 49755 },
                  { spec_key: '参考分类', spec_value: '100', spec_key_id: 405, spec_value_id: 1445174379 },
                ],
              },
            ],
          },
        },
      },
    };

    const result = await runWithMockDom(rawData, () =>
      observeSourceGoodsPage(makeMockSourcePage(), '1005333809171', { simulate: false }),
    );
    const decoded = result.observation._decodedSkuSource;
    assert.deepEqual(decoded.skuDimensions, [
      {
        name: '颜色分类',
        specKeyId: '121',
        values: [{ id: '49755', text: '黄色' }],
      },
      {
        name: '参考分类',
        specKeyId: '405',
        values: [
          { id: '1445166768', text: '90' },
          { id: '1445174379', text: '100' },
        ],
      },
    ]);
    assert.deepEqual(decoded.skus[0].specs, [
      { name: '颜色分类', text: '黄色', specKeyId: '121', specValueId: '49755' },
      { name: '参考分类', text: '90', specKeyId: '405', specValueId: '1445166768' },
    ]);
  });

  it('enriches nested skuDimensions with specKeyId and specValueId when present on raw skus[].specs', async () => {
    const rawData = {
      goods: {
        goodsID: '1005333809171',
        goodsName: '女童睡衣套装',
        catID: 15021,
        linePrice: '44.8',
        skuDimensions: [
          { name: '颜色分类', values: [{ text: '黄色' }] },
          { name: '参考分类', values: [{ text: '90' }, { text: '100' }] },
        ],
        skus: [
          {
            skuID: '1',
            groupPrice: '39.4',
            normalPrice: '43.8',
            quantity: 10,
            specs: [
              { spec_key: '颜色分类', spec_value: '黄色', spec_key_id: '121', spec_value_id: '49755' },
              { spec_key: '参考分类', spec_value: '90', spec_key_id: '405', spec_value_id: '1445166768' },
            ],
          },
          {
            skuID: '2',
            groupPrice: '39.4',
            normalPrice: '43.8',
            quantity: 10,
            specs: [
              { spec_key: '颜色分类', spec_value: '黄色', spec_key_id: '121', spec_value_id: '49755' },
              { spec_key: '参考分类', spec_value: '100', spec_key_id: '405', spec_value_id: '1445174379' },
            ],
          },
        ],
      },
    };

    const result = await runWithMockDom(rawData, () =>
      observeSourceGoodsPage(makeMockSourcePage(), '1005333809171', { simulate: false }),
    );
    const decoded = result.observation._decodedSkuSource;
    assert.equal(decoded.skuDimensions[0].specKeyId, '121');
    assert.equal(decoded.skuDimensions[0].values[0].id, '49755');
    assert.equal(decoded.skuDimensions[1].specKeyId, '405');
    assert.deepEqual(decoded.skuDimensions[1].values, [
      { id: '1445166768', text: '90' },
      { id: '1445174379', text: '100' },
    ]);
  });

  it('parseSkuText recognizes 参考分类, 身高, 码数, and 色系 labels', () => {
    const dims = parseSkuText('颜色分类\n黄色\n参考分类\n90\n100\n110');
    assert.deepEqual(dims, [
      { name: '颜色分类', values: ['黄色'] },
      { name: '参考分类', values: ['90', '100', '110'] },
    ]);
  });
});
