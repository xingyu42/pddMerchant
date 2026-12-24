import { withCommand } from '../../_runner.js';
import { getDraftDetailView } from '../../../services/goods-draft.js';

export const run = withCommand({
  name: 'goods.draft.get',
  needsAuth: true,
  needsMall: 'switch',
  allowAllAccounts: true,
  allowInRun: false,
  async run(ctx) {
    const { goodsId, commitId } = ctx.config;
    return getDraftDetailView(ctx, { goodsId, commitId: commitId ?? null });
  },
});
