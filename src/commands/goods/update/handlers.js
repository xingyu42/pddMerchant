import { withCommand } from '../../_runner.js';
import { validatePriceUpdateInput } from '../../../services/goods.js';
import { executeGoodsWrite } from '../../../services/goods-write.js';

export function validatePriceUpdateOptions({ goodsId, skuId, priceYuan, singlePriceYuan, marketPriceYuan }) {
  validatePriceUpdateInput({
    goodsId,
    skus: [{ sku_id: skuId, price_yuan: priceYuan, single_price_yuan: singlePriceYuan }],
    marketPriceYuan,
  });
}

function defineGoodsUpdateCommand(name, field, pickArgs) {
  return withCommand({
    name,
    needsAuth: true,
    needsMall: 'switch',
    allowAllAccounts: false,
    async run(ctx) {
      const { goodsId, confirm } = ctx.config;
      const data = await executeGoodsWrite(ctx, { field, goodsId, ...pickArgs(ctx.config), confirm });
      return { data, meta: { xhr_count: data.dry_run ? 0 : 1 } };
    },
  });
}

export const GOODS_UPDATE_HANDLERS = Object.freeze({
  status: defineGoodsUpdateCommand('goods.update.status', 'status', ({ status }) => ({ value: status })),
  price: defineGoodsUpdateCommand(
    'goods.update.price',
    'price_yuan',
    ({ priceYuan, skuId, singlePriceYuan, marketPriceYuan }) => ({
      value: priceYuan,
      skuId,
      singlePriceYuan,
      marketPriceYuan,
    }),
  ),
  stock: defineGoodsUpdateCommand('goods.update.stock', 'stock', ({ quantity, skuId }) => ({ value: quantity, skuId })),
  title: defineGoodsUpdateCommand('goods.update.title', 'title', ({ title }) => ({ value: title })),
});
