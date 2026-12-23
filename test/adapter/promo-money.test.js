import { describe, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { moneyToNumber, parseMoney, PROMO_ENTITY_REPORT, PROMO_HOURLY_REPORT } from '../../src/adapter/endpoints/promo.js';
import { createFactResponses } from '../fixtures/test-data.js';

describe('MoneyVO unit handling', () => {
  it('keeps YUAN values and bare numbers as yuan', () => {
    assert.equal(moneyToNumber({ unit: 'YUAN', value: '500', unitCode: 1 }), 500);
    assert.equal(moneyToNumber({ unit: 'yuan', value: 12.5 }), 12.5);
    assert.equal(moneyToNumber({ value: '7' }), 7);
    assert.equal(moneyToNumber(3), 3);
    assert.equal(moneyToNumber('4.5'), 4.5);
  });

  it('converts FEN values to yuan', () => {
    assert.equal(moneyToNumber({ unit: 'FEN', value: '2990' }), 29.9);
  });

  it('returns null with the unknown unit instead of guessing', () => {
    assert.deepEqual(parseMoney({ unit: 'JIAO', value: '10' }), { value: null, unknownUnit: 'JIAO' });
  });

  it('keeps missing or invalid amounts null rather than zero', () => {
    for (const value of [null, undefined, '', 'abc', true, {}, { unit: 'YUAN', value: null }, NaN]) {
      assert.equal(moneyToNumber(value), null);
    }
    assert.equal(moneyToNumber(0), 0);
    assert.equal(moneyToNumber({ unit: 'FEN', value: 0 }), 0);
  });

  it('reports unknown units from a report as warnings without failing the response', () => {
    const raw = createFactResponses()['endpoints/promo.entityReport.json'];
    raw.result.totalSumReport.netGmv = { unit: 'JIAO', value: '10' };
    raw.result.entityReportList[0].reportInfo.netGmv = { unit: 'JIAO', value: '5' };
    const report = PROMO_ENTITY_REPORT.normalize(raw);
    assert.equal(report.totals.netGmv, null);
    assert.equal(report.totals.spend, 100);
    assert.deepEqual(report.unitWarnings, ['推广金额单位未知（JIAO），相关金额输出为 null']);
    assert.equal(Object.hasOwn(report.totals, 'cost'), false);
  });

  it('reads nested reportInfo totals instead of emitting zeros', () => {
    const raw = createFactResponses()['endpoints/promo.entityReport.json'];
    raw.result.totalSumReport = {
      reportInfo: {
        impression: 1200,
        click: 60,
        gmv: { unit: 'YUAN', value: '500' },
        spend: { unit: 'FEN', value: '10000' },
        netGmv: { unit: 'YUAN', value: '450' },
        costPerOrder: { unit: 'YUAN', value: '25' },
      },
    };
    const report = PROMO_ENTITY_REPORT.normalize(raw);
    assert.equal(report.totals.impression, 1200);
    assert.equal(report.totals.click, 60);
    assert.equal(report.totals.gmv, 500);
    assert.equal(report.totals.spend, 100);
    assert.equal(report.totals.netGmv, 450);
    assert.equal(report.totals.costPerOrder, 25);
  });

  it('converts nested cost from fen when the spend field is absent', () => {
    const raw = createFactResponses()['endpoints/promo.entityReport.json'];
    raw.result.totalSumReport = {
      reportInfo: { impression: 400, click: 30, gmv: 130, cost: { unit: 'FEN', value: '1234' } },
    };
    assert.equal(PROMO_ENTITY_REPORT.normalize(raw).totals.spend, 12.34);
  });

  it('prefers nested reportInfo.spend over top-level cost consistently across totals, entities, and hourly reports', () => {
    const mixedRow = {
      cost: 0,
      reportInfo: { impression: 100, click: 10, gmv: 120, spend: 40 },
    };
    const entityReport = PROMO_ENTITY_REPORT.normalize({
      result: {
        totalSumReport: mixedRow,
        entityReportList: [mixedRow],
      },
    });
    assert.equal(entityReport.totals.spend, 40);
    assert.equal(entityReport.entities[0].spend, 40);

    const hourlyReport = PROMO_HOURLY_REPORT.normalize({
      result: {
        sumReport: mixedRow,
        hourlyReportList: [mixedRow],
      },
    });
    assert.equal(hourlyReport.totals.spend, 40);
  });

  it('extracts wrapped { value } count metrics consistently in totals and entities instead of emitting null/NaN', () => {
    const wrappedRow = {
      impression: { value: 100 },
      click: { value: '25' },
      gmv: { unit: 'YUAN', value: '50' },
      spend: { unit: 'FEN', value: '1000' },
    };
    const entityReport = PROMO_ENTITY_REPORT.normalize({
      result: {
        totalSumReport: wrappedRow,
        entityReportList: [wrappedRow],
      },
    });
    assert.equal(entityReport.totals.impression, 100);
    assert.equal(entityReport.totals.click, 25);
    assert.equal(entityReport.entities[0].impression, 100);
    assert.equal(entityReport.entities[0].click, 25);

    const hourlyReport = PROMO_HOURLY_REPORT.normalize({
      result: {
        sumReport: wrappedRow,
        hourlyReportList: [wrappedRow],
      },
    });
    assert.equal(hourlyReport.totals.impression, 100);
    assert.equal(hourlyReport.totals.click, 25);

    assert.throws(() => PROMO_ENTITY_REPORT.normalize({
      result: {
        totalSumReport: { ...wrappedRow, impression: { value: 'not-a-number' } },
        entityReportList: [],
      },
    }), { code: 'E_NETWORK' });
  });

  it('defaults entity report dates to the Asia/Shanghai calendar day', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-15T01:00:00+08:00'));
      const payload = PROMO_ENTITY_REPORT.buildPayload({}, { mallId: '900001' });
      assert.equal(payload.startDate, '2026-12-08');
      assert.equal(payload.endDate, '2026-12-15');
    } finally {
      vi.useRealTimers();
    }
  });
});
