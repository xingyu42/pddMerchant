import { runEndpoint } from '../adapter/run-endpoint.js';
import { settleAll } from '../infra/abort.js';
import { CS_OVERVIEW, CS_MONTH_TREND, CS_SALES_OVERVIEW, CS_MONTH_SALES_TREND,
  CS_TODAY_REALTIME, CS_TODAY_UNREPLY, CS_TODAY_HOUR_CONSULT } from '../adapter/endpoints/customer-service.js';
import { mallIdOf } from './views/_shared.js';
import { toCustomerServiceView, CUSTOMER_SERVICE_REPORT } from './views/customer-service.js';
import { createReport, runReport } from './operating-report.js';
import { collectToday } from './today.js';
import { windowEndingDaysAgo, windowEndingYesterday } from './report-windows.js';

export { CUSTOMER_SERVICE_REPORT };

// 平台只提供 3 天之前的销售数据：询单后 3 日内的下单都计入询单当日。
const SALES_LAG_DAYS = 3;
// 销售数据页自定义日期的可选范围是 [今天-64, 今天-3]，共 62 天；更长的 --days 收到这个范围。
const SALES_MAX_DAYS = 62;
const withinWindow = (window) => (item) => item.statDate >= window.start_date && item.statDate <= window.end_date;

async function collectSales(ctx, report, days) {
  const window = windowEndingDaysAgo(Math.min(days, SALES_MAX_DAYS), SALES_LAG_DAYS);
  const summary = await runEndpoint(ctx.page, CS_SALES_OVERVIEW,
    { startDate: window.start_date, endDate: window.end_date }, ctx);
  const trend = await report.optional('sales_trend_unavailable', async () => {
    const items = await runEndpoint(ctx.page, CS_MONTH_SALES_TREND, {}, ctx);
    return { items: items.filter(withinWindow(window)) };
  });
  return { window, summary, trend };
}

export async function getCustomerServiceView(ctx, { days = CUSTOMER_SERVICE_REPORT.days.default } = {}) {
  return runReport(ctx, CUSTOMER_SERVICE_REPORT, { days, window: windowEndingYesterday }, async (report) => {
    const { window, hints } = report;
    const trendHints = [];
    const salesHints = [];
    const todayHints = [];
    const trendReport = createReport(ctx, CUSTOMER_SERVICE_REPORT, { window, hints: trendHints });
    const salesReport = createReport(ctx, CUSTOMER_SERVICE_REPORT, { window, hints: salesHints });
    const todayReport = createReport(ctx, CUSTOMER_SERVICE_REPORT, { window, hints: todayHints });
    const [info, trend, sales, today] = await settleAll([
      runEndpoint(ctx.page, CS_OVERVIEW, { startDate: window.start_date, endDate: window.end_date }, ctx),
      trendReport.optional('trend_unavailable', async () => {
        const items = await runEndpoint(ctx.page, CS_MONTH_TREND, {}, ctx);
        return { items: items.filter(withinWindow(window)) };
      }),
      salesReport.optional('sales_unavailable', () => collectSales(ctx, salesReport, window.days)),
      collectToday(todayReport, async ({ date }) => {
        const [realtime, unreply, hourly] = await settleAll([
          runEndpoint(ctx.page, CS_TODAY_REALTIME, {}, ctx),
          runEndpoint(ctx.page, CS_TODAY_UNREPLY, {}, ctx),
          runEndpoint(ctx.page, CS_TODAY_HOUR_CONSULT, { startDate: date, endDate: date }, ctx),
        ]);
        return { realtime, unreply, hourly };
      }),
    ]);
    hints.push(...trendHints, ...salesHints, ...todayHints);
    return toCustomerServiceView(info, { window, trend, sales, today, hints, mallId: mallIdOf(ctx) });
  });
}
