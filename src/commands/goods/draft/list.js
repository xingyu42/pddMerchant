import { withCommand } from '../../_runner.js';
import { listDraftsView } from '../../../services/goods-draft.js';

export const run = withCommand({
  name: 'goods.draft.list',
  needsAuth: true,
  needsMall: 'switch',
  allowAllAccounts: true,
  allowInRun: false,
  async run(ctx) {
    const { goodsId, page, size } = ctx.config;
    return listDraftsView(ctx, { goodsId: goodsId ?? null, page, size });
  },
});
