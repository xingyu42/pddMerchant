import { runEndpoint } from '../adapter/run-endpoint.js';
import { TRAFFIC_READY_TIME, TRAFFIC_OVERVIEW, TRAFFIC_TODAY_FLOW, TRAFFIC_TODAY_TRADE } from '../adapter/endpoints/traffic.js';
import { throwIfAborted } from '../infra/abort.js';
import { mallIdOf } from './views/_shared.js';
import { toTrafficView, TRAFFIC_REPORT } from './views/traffic.js';
import { runReport } from './operating-report.js';
import { collectToday } from './today.js';
import { windowEndingAt } from './report-windows.js';

export { TRAFFIC_REPORT };

// 窗口截止日取平台流量就绪日；未就绪日期会让商品明细返回空列表
export async function readTrafficWindow(ctx, days) {
  throwIfAborted(ctx.signal);
  const end = await runEndpoint(ctx.page, TRAFFIC_READY_TIME, {}, ctx);
  return windowEndingAt(days, end);
}

export async function getTrafficView(ctx, { days = TRAFFIC_REPORT.days.default } = {}) {
  return runReport(ctx, TRAFFIC_REPORT, { days }, async (report) => {
    const historyPromise = (async () => {
      const window = await readTrafficWindow(ctx, days);
      report.window = window;
      const { start_date: start, end_date: end } = window;
      const rows = await runEndpoint(ctx.page, TRAFFIC_OVERVIEW, { beginDate: start, endDate: end }, ctx);
      return { window, start, end, rows };
    })();
    const todayPromise = collectToday(report, async ({ date }) => {
      const [flow, trade] = await Promise.all([
        runEndpoint(ctx.page, TRAFFIC_TODAY_FLOW, {}, ctx),
        runEndpoint(ctx.page, TRAFFIC_TODAY_TRADE, { queryDate: date }, ctx),
      ]);
      return { flow, trade };
    });
    const [{ window, start, end, rows }, today] = await Promise.all([historyPromise, todayPromise]);
    return toTrafficView(rows.filter((row) => row.statDate >= start && row.statDate <= end),
      { window, today, hints: report.hints, mallId: mallIdOf(ctx) });
  });
}
