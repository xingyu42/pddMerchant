import { withCommand } from '../_runner.js';
import { getGoodsListView } from '../../services/goods.js';

export const run = withCommand({
  name: 'goods.list',
  needsAuth: true,
  needsMall: 'switch',
  async run(ctx) {
    const { page, size, status, goodsId, keyword, withSkus, lowStock } = ctx.config;
    const data = await getGoodsListView(
      ctx.page,
      { page, size, status, goodsIds: goodsId, keyword, withSkus, lowStock },
      ctx,
    );
    return { data, meta: { xhr_count: 1 } };
  },
});
