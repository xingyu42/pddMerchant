import { withCommand } from '../../_runner.js';
import { fetchSourceGoods } from '../../../services/goods-publish.js';

export const run = withCommand({
  name: 'goods.source.fetch',
  lifecycle: 'local',
  needsAccount: 'none',
  needsMall: 'none',
  allowAllAccounts: false,
  async run(ctx) {
    return fetchSourceGoods(ctx, ctx.config?.url, {
      outFile: ctx.config?.out,
      headed: Boolean(ctx.config?.headed),
      consumerAccount: ctx.config?.consumerAccount,
    });
  },
});
