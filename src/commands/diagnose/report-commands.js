import { withCommand } from '../_runner.js';

function defineDiagnoseReportCommand(name, loadView) {
  return withCommand({
    name,
    needsAuth: true,
    needsMall: 'switch',
    async run(ctx) {
      return (await loadView())(ctx, { days: ctx.config?.days });
    },
  });
}

export const DIAGNOSE_REPORT_HANDLERS = Object.freeze({
  traffic: defineDiagnoseReportCommand('diagnose.traffic', async () => (await import('../../services/traffic.js')).getTrafficView),
  'customer-service': defineDiagnoseReportCommand('diagnose.customer-service', async () => (await import('../../services/customer-service.js')).getCustomerServiceView),
  reviews: defineDiagnoseReportCommand('diagnose.reviews', async () => (await import('../../services/reviews.js')).getReviewsView),
  'after-sales': defineDiagnoseReportCommand('diagnose.after-sales', async () => (await import('../../services/sale-quality.js')).getShopAfterSalesQualityView),
});
