import { withCommand } from '../../_runner.js';
import { updateExistingDraft } from '../../../services/goods-draft.js';

export const run = withCommand({
  name: 'goods.draft.update',
  needsAuth: true,
  needsMall: 'switch',
  allowAllAccounts: false,
  allowInRun: false,
  async run(ctx) {
    const { goodsId, commitId, title, costTemplate, confirm } = ctx.config;
    return updateExistingDraft(ctx, {
      goodsId,
      commitId: commitId ?? null,
      title,
      costTemplateId: costTemplate,
      confirm: Boolean(confirm),
    });
  },
});
