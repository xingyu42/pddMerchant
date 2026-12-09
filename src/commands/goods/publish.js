import { withCommand } from '../_runner.js';
import { publishGoods } from '../../services/goods-publish.js';

export const run = withCommand({
  name: 'goods.publish',
  needsAuth: true,
  needsMall: 'switch',
  allowAllAccounts: false,
  allowInRun: false,
  async run(ctx) {
    const { url, sourceFile, sourceHeaded, confirm, costTemplate } = ctx.config;

    return publishGoods(ctx, { url, sourceFile }, {
      draftOnly: !confirm,
      costTemplateId: costTemplate ?? null,
      sourceHeaded: Boolean(sourceHeaded),
    });
  },
});
