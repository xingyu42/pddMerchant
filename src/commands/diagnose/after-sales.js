import { withCommand } from '../_runner.js';
import { getShopAfterSalesQualityView } from '../../services/sale-quality.js';

export const run = withCommand({
  name: 'diagnose.after-sales',
  needsAuth: true,
  needsMall: 'switch',
  async run(ctx) {
    return getShopAfterSalesQualityView(ctx, { days: ctx.config?.days });
  },
});
