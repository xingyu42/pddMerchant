import { runEndpoint } from '../adapter/run-endpoint.js';
import {
  SALE_QUALITY_READY_DATE,
  SALE_QUALITY_DETAIL,
  SALE_QUALITY_LIST,
  SALE_QUALITY_TOP_GOODS,
} from '../adapter/endpoints/sale-quality.js';
import { settleAll, throwIfAborted } from '../infra/abort.js';
import { mallIdOf } from './views/_shared.js';
import { AFTER_SALES_QUALITY_REPORT, toAfterSalesQualityView } from './views/sale-quality.js';
import { runReport } from './operating-report.js';
import { windowEndingAt } from './report-windows.js';

export async function getShopAfterSalesQualityView(ctx, { days = AFTER_SALES_QUALITY_REPORT.days.default } = {}) {
  return runReport(ctx, AFTER_SALES_QUALITY_REPORT, { days }, async (report) => {
    throwIfAborted(ctx.signal);
    const readyDate = await runEndpoint(ctx.page, SALE_QUALITY_READY_DATE, {}, ctx);
    const window = windowEndingAt(days, readyDate);
    const [detail, trendRows, topGoods] = await settleAll([
      runEndpoint(ctx.page, SALE_QUALITY_DETAIL, { queryDate: readyDate }, ctx),
      report.optional('trend_unavailable', async () =>
        runEndpoint(ctx.page, SALE_QUALITY_LIST, { startDate: window.start_date, endDate: window.end_date }, ctx)),
      report.optional('top_goods_unavailable', async () =>
        runEndpoint(ctx.page, SALE_QUALITY_TOP_GOODS, { queryDate: readyDate }, ctx)),
    ]);
    const trend = trendRows === null
      ? null
      : { ...window, items: trendRows.filter((row) => row.statDate >= window.start_date && row.statDate <= window.end_date) };
    return toAfterSalesQualityView(detail, {
      readyDate,
      trend,
      topGoods,
      hints: report.hints,
      mallId: mallIdOf(ctx),
    });
  });
}
