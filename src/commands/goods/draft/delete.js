import { withCommand } from '../../_runner.js';
import { deleteExistingDraft } from '../../../services/goods-draft.js';

export const run = withCommand({
  name: 'goods.draft.delete',
  needsAuth: true,
  needsMall: 'switch',
  allowAllAccounts: false,
  allowInRun: false,
  async run(ctx) {
    const { goodsId, commitId, confirm } = ctx.config;
    return deleteExistingDraft(ctx, { goodsId, commitId: commitId ?? null, confirm: Boolean(confirm) });
  },
});
