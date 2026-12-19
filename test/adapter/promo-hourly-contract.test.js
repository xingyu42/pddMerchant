import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import { PDD_HOME } from '../../src/adapter/auth-state.js';
import { resolveEndpointStrategy } from '../../src/adapter/endpoint-strategy-resolver.js';
import { PROMO_HOURLY_REPORT } from '../../src/adapter/endpoints/promo.js';
import { ExitCodes } from '../../src/infra/errors.js';
import { getPromoReport } from '../../src/services/promo.js';
import { createMemoryEndpointTransport, createTestCtx } from '../helpers/test-ctx.js';

function createRangeReportRaw({ hourlyReportList, hourlyPoints, sumReport, anchorPoints } = {}) {
  const result = {
    sumReport: sumReport !== undefined ? sumReport : {
      impression: 1200,
      click: 60,
      gmv: { unit: 'YUAN', value: '500.00', unitCode: 1 },
      spend: { unit: 'YUAN', value: '100.00', unitCode: 1 },
      netGmv: { unit: 'YUAN', value: '450.00', unitCode: 1 },
      costPerOrder: { unit: 'FEN', value: '2500', unitCode: 100 },
      orderNum: 4,
    },
    ...(hourlyReportList !== undefined ? { hourlyReportList } : {}),
    ...(hourlyPoints !== undefined ? { hourlyPoints } : {}),
    ...(anchorPoints !== undefined ? { anchorPoints } : { anchorPoints: { operatorLogs: [] } }),
  };
  return { success: true, errorCode: 1000, errorMsg: null, result };
}

function createHourRow(hour, overrides = {}) {
  return {
    date: '2026-12-14 00:00:00',
    hour,
    impression: 100,
    click: 5,
    gmv: { unit: 'YUAN', value: '50.00', unitCode: 1 },
    spend: { unit: 'YUAN', value: '10.00', unitCode: 1 },
    netGmv: { unit: 'YUAN', value: '45.00', unitCode: 1 },
    costPerOrder: { unit: 'YUAN', value: '10.00', unitCode: 1 },
    orderNum: 1,
    ...overrides,
  };
}

describe('PROMO_HOURLY_REPORT contract', () => {
  it('targets queryRangeReport via yingxiao-api on PDD_HOME without legacy urlPattern', () => {
    assert.equal(PROMO_HOURLY_REPORT.name, 'promo.hourlyReport');
    assert.equal(PROMO_HOURLY_REPORT.readOnly, true);
    assert.equal(PROMO_HOURLY_REPORT.strategy, 'yingxiao-api');
    assert.equal(PROMO_HOURLY_REPORT.nav?.url, PDD_HOME);
    assert.equal(PROMO_HOURLY_REPORT.apiUrl, '/mms-gateway/poseidon/api/report/queryRangeReport');
    assert.equal(PROMO_HOURLY_REPORT.urlPattern, undefined);
    assert.deepEqual(resolveEndpointStrategy(PROMO_HOURLY_REPORT), {
      strategy: 'yingxiao-api',
      explicit: true,
      ambiguous: false,
    });
  });

  it('defaults to a single-day YYYY-MM-DD payload for today so hourlyReportList populates', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-14T02:00:00+08:00'));
      const payload = PROMO_HOURLY_REPORT.buildPayload({}, { mallId: '445301049' });
      assert.deepEqual(payload, {
        clientType: 1,
        entityId: '445301049',
        queryDimensionType: 0,
        endDayHour: 23,
        startDate: '2026-12-14',
        endDate: '2026-12-14',
        reportPromotionType: 9,
        blockTypes: [5],
        returnAnchorPoints: true,
      });
      assert.match(payload.startDate, /^\d{4}-\d{2}-\d{2}$/);
      assert.match(payload.endDate, /^\d{4}-\d{2}-\d{2}$/);
      const explicitUndefined = PROMO_HOURLY_REPORT.buildPayload(
        { date: undefined, startDate: undefined, endDate: undefined, since: undefined, until: undefined },
        { mallId: '445301049' },
      );
      assert.equal(explicitUndefined.startDate, '2026-12-14');
      assert.equal(explicitUndefined.endDate, '2026-12-14');
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports single-day date params, single-sided dates, explicit ranges, and promotionType', () => {
    assert.deepEqual(
      (({ startDate, endDate, reportPromotionType }) => ({ startDate, endDate, reportPromotionType }))(
        PROMO_HOURLY_REPORT.buildPayload({ date: '2026-12-13', promotionType: 2 }, { mallId: '445301049' }),
      ),
      { startDate: '2026-12-13', endDate: '2026-12-13', reportPromotionType: 2 },
    );

    const byDateObj = PROMO_HOURLY_REPORT.buildPayload({ date: new Date('2026-12-12T00:00:00+08:00') });
    assert.equal(byDateObj.startDate, '2026-12-12');
    assert.equal(byDateObj.endDate, '2026-12-12');

    const singleStart = PROMO_HOURLY_REPORT.buildPayload({ startDate: '2026-12-13' });
    assert.equal(singleStart.startDate, '2026-12-13');
    assert.equal(singleStart.endDate, '2026-12-13');

    const singleEnd = PROMO_HOURLY_REPORT.buildPayload({ endDate: '2026-12-13' });
    assert.equal(singleEnd.startDate, '2026-12-13');
    assert.equal(singleEnd.endDate, '2026-12-13');

    const singleSince = PROMO_HOURLY_REPORT.buildPayload({ since: new Date('2026-12-11T00:00:00Z') });
    assert.equal(singleSince.startDate, '2026-12-11');
    assert.equal(singleSince.endDate, '2026-12-11');

    const explicitRange = PROMO_HOURLY_REPORT.buildPayload({ startDate: '2026-12-07', endDate: '2026-12-13' });
    assert.equal(explicitRange.startDate, '2026-12-07');
    assert.equal(explicitRange.endDate, '2026-12-13');

    const sinceUntilDates = PROMO_HOURLY_REPORT.buildPayload({
      since: new Date('2026-12-07T00:00:00Z'),
      until: new Date('2026-12-13T00:00:00Z'),
    });
    assert.equal(sinceUntilDates.startDate, '2026-12-07');
    assert.equal(sinceUntilDates.endDate, '2026-12-13');

    const sinceUntilStrings = PROMO_HOURLY_REPORT.buildPayload({ since: '2026-12-08', until: '2026-12-10' });
    assert.equal(sinceUntilStrings.startDate, '2026-12-08');
    assert.equal(sinceUntilStrings.endDate, '2026-12-10');
  });

  it.each([
    ['timestamp string', { startDate: '2026-12-14 00:00:00' }],
    ['invalid calendar date', { endDate: '2026-02-30' }],
    ['compact date', { date: '20261214' }],
    ['non-date string', { since: 'today' }],
    ['invalid Date instance', { since: new Date('invalid') }],
    ['null date', { date: null }],
    ['numeric date', { until: 20261214 }],
    ['inverted range', { startDate: '2026-12-14', endDate: '2026-12-13' }],
  ])('rejects invalid payload dates (%s) with E_USAGE', (_label, params) => {
    assert.throws(
      () => PROMO_HOURLY_REPORT.buildPayload(params, { mallId: '445301049' }),
      { code: 'E_USAGE', exitCode: ExitCodes.USAGE },
    );
  });

  it('normalizes live queryRangeReport hourlyReportList responses and empty multi-day arrays', () => {
    const rows = [createHourRow(0), createHourRow(1)];
    const raw = createRangeReportRaw({ hourlyReportList: rows });
    const normalized = PROMO_HOURLY_REPORT.normalize(raw);

    assert.equal(normalized.totals.impression, 1200);
    assert.equal(normalized.totals.click, 60);
    assert.equal(normalized.totals.gmv, 500);
    assert.equal(normalized.totals.spend, 100);
    assert.equal(normalized.totals.netGmv, 450);
    assert.equal(normalized.totals.costPerOrder, 25);
    assert.deepEqual(normalized.hourlyPoints, rows);
    assert.deepEqual(normalized.anchorPoints, { operatorLogs: [] });
    assert.deepEqual(normalized.unitWarnings, []);
    assert.equal(normalized.raw, raw);

    const multiDay = PROMO_HOURLY_REPORT.normalize(createRangeReportRaw({
      hourlyReportList: [],
      anchorPoints: null,
    }));
    assert.deepEqual(multiDay.hourlyPoints, []);
    assert.deepEqual(multiDay.anchorPoints, {});
  });

  it('reports unknown money units and cost fallback on hourlyReportList', () => {
    const rows = [createHourRow(0, { spend: undefined, cost: { unit: 'FEN', value: '500' } })];
    const raw = createRangeReportRaw({
      hourlyReportList: rows,
      sumReport: {
        impression: 100,
        click: 10,
        gmv: { unit: 'YUAN', value: '20' },
        cost: { unit: 'FEN', value: '500' },
        netGmv: { unit: 'JIAO', value: '10' },
      },
    });
    const normalized = PROMO_HOURLY_REPORT.normalize(raw);
    assert.deepEqual(normalized.hourlyPoints, rows);
    assert.equal(normalized.totals.spend, 5);
    assert.equal(normalized.totals.netGmv, null);
    assert.deepEqual(normalized.unitWarnings, ['推广金额单位未知（JIAO），相关金额输出为 null']);
  });

  it.each([
    ['null payload', null],
    ['missing result', { success: true }],
    ['null result', { success: true, result: null }],
    ['array result', { success: true, result: [] }],
    ['missing hourlyReportList', createRangeReportRaw()],
    ['null hourlyReportList', createRangeReportRaw({ hourlyReportList: null })],
    ['non-array hourlyReportList', createRangeReportRaw({ hourlyReportList: 'bad' })],
    ['missing sumReport metrics', createRangeReportRaw({ hourlyReportList: [], sumReport: { impression: 0 } })],
    ['non-object sumReport', createRangeReportRaw({ hourlyReportList: [], sumReport: null })],
    ['malformed hourlyReportList item', createRangeReportRaw({ hourlyReportList: [{ hour: 0 }] })],
  ])('fails closed on invalid response shape (%s)', (_label, raw) => {
    assert.throws(
      () => PROMO_HOURLY_REPORT.normalize(raw),
      { code: 'E_NETWORK', exitCode: ExitCodes.NETWORK },
    );
  });

  it('flows cleanly through getPromoReport({ type: "hourly" })', async () => {
    const rows = [createHourRow(0), createHourRow(1)];
    const transport = createMemoryEndpointTransport({
      responses: { 'promo.hourlyReport': createRangeReportRaw({ hourlyReportList: rows }) },
    });
    const ctx = createTestCtx({ transport, mallId: '445301049' });

    const report = await getPromoReport(ctx.page, { type: 'hourly', date: '2026-12-14' }, ctx);
    assert.equal(transport.calls.length, 1);
    assert.equal(transport.calls[0].name, 'promo.hourlyReport');
    assert.equal(transport.calls[0].payload.startDate, '2026-12-14');
    assert.equal(transport.calls[0].payload.endDate, '2026-12-14');
    assert.equal(report.hourlyPoints.length, 2);
    assert.equal(report.totals.gmv, 500);
  });
});
