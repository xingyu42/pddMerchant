import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { splitProductImages } from '../../src/adapter/goods-publish/source-scraper.js';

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
