import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { PDD_HOME } from '../../src/adapter/auth-state.js';
import {
  SALE_QUALITY_READY_DATE,
  SALE_QUALITY_DETAIL,
  SALE_QUALITY_LIST,
  SALE_QUALITY_TOP_GOODS,
} from '../../src/adapter/endpoints/sale-quality.js';
import { createUpstreamSaleQuality, createUpstreamSaleQualityTopGoods } from '../fixtures/test-data.js';

const ok = (result) => ({ success: true, errorCode: 1000000, result });

describe('sale quality page-api endpoint contracts', () => {
  it('calls all four saleQuality endpoints via page-api directly from PDD_HOME', () => {
    for (const [spec, apiUrl] of [
      [SALE_QUALITY_READY_DATE, '/sydney/api/saleQuality/getReadyDate'],
      [SALE_QUALITY_DETAIL, '/sydney/api/saleQuality/querySaleQualityDetailInfo'],
      [SALE_QUALITY_LIST, '/sydney/api/saleQuality/querySaleQualityList'],
      [SALE_QUALITY_TOP_GOODS, '/sydney/api/saleQuality/querySaleQualityTopGoodsDetailList'],
    ]) {
      assert.equal(spec.strategy, 'page-api', spec.name);
      assert.equal(spec.nav.url, PDD_HOME, spec.name);
      assert.equal(spec.apiUrl, apiUrl, spec.name);
      assert.equal(spec.errorMap, 'upstream', spec.name);
    }
    assert.deepEqual(SALE_QUALITY_READY_DATE.buildPayload({}), {});
    assert.deepEqual(SALE_QUALITY_DETAIL.buildPayload({ queryDate: '2026-10-30' }), { queryDate: '2026-10-30' });
    assert.deepEqual(
      SALE_QUALITY_LIST.buildPayload({ startDate: '2026-10-24', endDate: '2026-10-30' }),
      { startDate: '2026-10-24', endDate: '2026-10-30' },
    );
    assert.deepEqual(SALE_QUALITY_TOP_GOODS.buildPayload({ queryDate: '2026-10-30' }), { queryDate: '2026-10-30' });
  });

  it('validates readyDate and projects allowlisted detail/list/topGoods fields while stripping hdThumbUrl and extra keys', () => {
    assert.equal(SALE_QUALITY_READY_DATE.normalize(ok('2026-10-30')), '2026-10-30');
    assert.throws(() => SALE_QUALITY_READY_DATE.normalize(ok('2026-02-30')), { code: 'E_NETWORK' });
    assert.throws(() => SALE_QUALITY_READY_DATE.normalize(ok(null)), { code: 'E_NETWORK' });

    const detail = SALE_QUALITY_DETAIL.normalize(ok(createUpstreamSaleQuality({ extraNoise: 'hidden' })));
    assert.equal(detail.statDate, '2026-10-30');
    assert.equal(detail.avgSucRfProcTime1m, 1.25);
    assert.equal('checkInsurancePunish' in detail, false);
    assert.equal('extraNoise' in detail, false);

    const list = SALE_QUALITY_LIST.normalize(ok([createUpstreamSaleQuality({ statDate: '2026-10-29' })]));
    assert.equal(list.length, 1);
    assert.equal(list[0].statDate, '2026-10-29');
    assert.throws(() => SALE_QUALITY_LIST.normalize(ok([{ statDate: 'bad-date' }])), { code: 'E_NETWORK' });

    const topGoods = SALE_QUALITY_TOP_GOODS.normalize(ok([createUpstreamSaleQualityTopGoods({ extraKey: 1 })]));
    assert.equal(topGoods.length, 1);
    assert.equal(topGoods[0].goodsId, 101);
    assert.equal('hdThumbUrl' in topGoods[0], false);
    assert.equal('goodsStatus' in topGoods[0], false);
    assert.equal('extraKey' in topGoods[0], false);
    assert.deepEqual(SALE_QUALITY_TOP_GOODS.normalize(ok(null)), []);
  });

  it('rejects font-obfuscated PUA glyphs in numeric fields while allowing PUA characters in goodsName', () => {
    assert.throws(
      () => SALE_QUALITY_DETAIL.normalize(ok(createUpstreamSaleQuality({ rfSucRto1m: '\uE001.\uE002' }))),
      { code: 'E_BUSINESS', message: '平台返回字体混淆数据' },
    );
    assert.throws(
      () => SALE_QUALITY_TOP_GOODS.normalize(ok([createUpstreamSaleQualityTopGoods({ rfSucOrdrAmt1m: '\uE123' })])),
      { code: 'E_BUSINESS', message: '平台返回字体混淆数据' },
    );
    const allowed = SALE_QUALITY_TOP_GOODS.normalize(ok([createUpstreamSaleQualityTopGoods({ goodsName: 'Tea \uE001' })]));
    assert.equal(allowed[0].goodsName, 'Tea \uE001');
  });
});
