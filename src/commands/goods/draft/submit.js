import { withCommand } from '../../_runner.js';
import { submitExistingDraft } from '../../../services/goods-draft.js';

export const run = withCommand({
  name: 'goods.draft.submit',
  needsAuth: true,
  needsMall: 'switch',
  allowAllAccounts: false,
  allowInRun: false,
  async run(ctx) {
    const { goodsId, commitId, confirm } = ctx.config;
    return submitExistingDraft(ctx, { goodsId, commitId: commitId ?? null, confirm: Boolean(confirm) });
  },
});
