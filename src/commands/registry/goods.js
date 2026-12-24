import { InvalidArgumentError, Option } from 'commander';
import { lazyCommand } from '../lazy-command.js';
import { registerDraft } from '../goods/draft/register.js';
import {
  goodsIdArg, goodsIdListArg, integerArg, nonEmptyStringArg, preserveParseErrorCommand, starsArg,
  validateParsedOptions, withReportDays,
} from '../option-parsers.js';
import { GOODS_REVIEWS_REPORT } from '../../services/views/reviews.js';
import { GOODS_TRAFFIC_REPORT } from '../../services/views/goods-traffic.js';
import { GOODS_PROFIT_REPORT } from '../../services/views/goods-profit.js';
import { DEFAULT_RECEIPT_CALIBER, GOODS_PRICE_MAX_PAGE_SIZE, RECEIPT_CALIBERS, describeReceiptCalibers }
  from '../../services/views/goods-receipt.js';

function registerCosts(goods, wireAction) {
  const costs = goods.command('cost').description('本地商品成本（写入需 --confirm）');
  wireAction(costs.command('list').option('--goods-id <id>', '商品 ID'), 'goods.cost.list',
    lazyCommand(async () => (await import('../goods/cost/list.js')).run));
  wireAction(costs.command('set').requiredOption('--goods-id <id>', '商品 ID').option('--spec <text>', '精确规格文本')
    .requiredOption('--purchase-yuan <yuan>', '每件货本（元）').requiredOption('--packaging-yuan <yuan>', '每单包材（元）')
    .requiredOption('--courier-yuan <yuan>', '每单快递（元）')
    .option('--technical-service-yuan <yuan>', '每单技术服务费（元）').option('--confirm', '确认保存，默认预演'),
  'goods.cost.set', lazyCommand(async () => (await import('../goods/cost/set.js')).run));
  wireAction(costs.command('remove').requiredOption('--goods-id <id>', '商品 ID')
    .option('--spec <text>', '仅删除此规格；缺省仅删除默认行').option('--confirm', '确认删除，默认预演'),
  'goods.cost.remove', lazyCommand(async () => (await import('../goods/cost/remove.js')).run));
  wireAction(costs.command('import <file>').description('导入 JSON 成本记录').option('--confirm', '确认导入，默认预演'),
    'goods.cost.import', lazyCommand(async () => (await import('../goods/cost/import.js')).run));
}

function registerReads(goods, wireAction) {
  wireAction(withReportDays(goods.command('traffic').description('商品区间流量与推广直接成交拆分'), GOODS_TRAFFIC_REPORT)
    .option('--goods-id <id>', '商品 ID'), 'goods.traffic',
  lazyCommand(async () => (await import('../goods/traffic.js')).run));
  wireAction(withReportDays(goods.command('reviews').description('评价明细（默认保留实质内容与中差评，支持 --all 与 --min-length，可按商品与星级筛选）'),
    GOODS_REVIEWS_REPORT)
    .option('--goods-id <id>', '商品 ID，缺省为全店', goodsIdArg)
    .option('--stars <list>', '星级筛选，1–5 逗号分隔，缺省为全部星级', starsArg)
    .addOption(new Option('--all', '跳过内容过滤，返回全部评价').conflicts('minLength'))
    .addOption(new Option('--min-length <n>', '仅保留清洗后主评或追评有效字数不少于指定值的评价（与 --all 互斥）')
      .argParser(integerArg(1)).conflicts('all')),
  'goods.reviews', lazyCommand(async () => (await import('../goods/reviews.js')).run));
  wireAction(goods.command('receipt').description('SKU 预估实收（平台报告值，按商家出资口径）')
    .option('--goods-id <id>', '商品 ID，可重复或逗号分隔', goodsIdListArg)
    .option('--page <n>', '页码', integerArg(1), 1)
    .option('--size <n>', `每页商品数（1–${GOODS_PRICE_MAX_PAGE_SIZE}）`, integerArg(1, GOODS_PRICE_MAX_PAGE_SIZE),
      GOODS_PRICE_MAX_PAGE_SIZE)
    .addOption(new Option('--caliber <name>', `商家出资口径：${describeReceiptCalibers()}`)
      .choices(Object.keys(RECEIPT_CALIBERS)).default(DEFAULT_RECEIPT_CALIBER)),
  'goods.receipt', lazyCommand(async () => (await import('../goods/receipt.js')).run));
  const listCommand = goods
    .command('list')
    .description('商品列表（支持服务端按 ID/标题筛选，加 --low-stock 筛选低库存/缺货商品并展开规格）')
    .option('--page <n>', '页码', integerArg(1), 1)
    .option('--size <n>', '每页数量（默认 10；--low-stock 模式默认 50）', integerArg(1))
    .option('--status <s>', '状态筛选：onsale | offline', 'onsale')
    .option('--goods-id <id>', '按商品 ID 筛选，可重复或逗号分隔（服务端筛选）', goodsIdListArg)
    .option('--keyword <text>', '按商品标题关键词筛选（服务端筛选）', nonEmptyStringArg('关键词'))
    .option('--with-skus', '展开每个商品的 SKU 规格明细（含编码与库存）', false)
    .option('--low-stock [threshold]', '仅筛选低库存/缺货商品（总库存或任一在售规格 ≤ 阈值，默认 10；自动展开规格）', integerArg(0));
  preserveParseErrorCommand(listCommand);
  wireAction(listCommand, 'goods.list', lazyCommand(async () => (await import('../goods/list.js')).run));
  wireAction(
    goods
      .command('segment')
      .description('商品近 30 天销量与库存统计')
      .option('--size <n>', '商品分页大小', integerArg(1), 50)
      .option('--max-pages <n>', '最大商品页数', integerArg(1), 10)
      .option('--no-promo', '跳过推广 ROI 数据'),
    'goods.segment',
    lazyCommand(async () => (await import('../goods/segment.js')).run)
  );
}

function skuIdArg(value) {
  const id = String(value).trim();
  if (!/^[1-9]\d*$/.test(id)) throw new InvalidArgumentError('需为正整数字符串形式的 SKU ID');
  return id;
}

function registerStatusAndPrice(goodsUpdate, wireAction) {
  const statusCommand = goodsUpdate
    .command('status')
    .description('上下架')
    .requiredOption('--goods-id <id>', '商品 ID', goodsIdArg)
    .requiredOption('--status <s>', '目标状态: onsale | offline')
    .option('--confirm', '确认执行（默认 dry-run）');
  preserveParseErrorCommand(statusCommand);
  wireAction(
    statusCommand,
    'goods.update.status',
    lazyCommand(async () => (await import('../goods/update/handlers.js')).GOODS_UPDATE_HANDLERS.status)
  );
  const priceCommand = goodsUpdate
    .command('price')
    .description('修改价格（拼单价与单买价按元输入，默认预演；提交后可能需平台审核生效）')
    .requiredOption('--goods-id <id>', '商品 ID', goodsIdArg)
    .requiredOption('--sku-id <id>', 'SKU ID（正整数字符串）', skuIdArg)
    .requiredOption('--price-yuan <yuan>', '拼单价（元，最多 2 位小数，例如 29.9）')
    .requiredOption('--single-price-yuan <yuan>', '单买价（元，须至少比拼单价高 1.00 元）')
    .option('--market-price-yuan <yuan>', '参考价（元，可选；若传须严格高于单买价）')
    .option('--confirm', '确认执行（默认 dry-run）');
  preserveParseErrorCommand(priceCommand);
  validateParsedOptions(priceCommand, async (options) => {
    const { validatePriceUpdateOptions } = await import('../goods/update/handlers.js');
    validatePriceUpdateOptions(options);
  });
  wireAction(
    priceCommand,
    'goods.update.price',
    lazyCommand(async () => (await import('../goods/update/handlers.js')).GOODS_UPDATE_HANDLERS.price)
  );
}

function registerOtherUpdates(goodsUpdate, wireAction) {
  const stockCommand = goodsUpdate
    .command('stock')
    .description('修改库存')
    .requiredOption('--goods-id <id>', '商品 ID', goodsIdArg)
    .requiredOption('--quantity <n>', '库存数量', integerArg(0))
    .option('--sku-id <id>', 'SKU ID（可选）')
    .option('--confirm', '确认执行（默认 dry-run）');
  preserveParseErrorCommand(stockCommand);
  wireAction(
    stockCommand,
    'goods.update.stock',
    lazyCommand(async () => (await import('../goods/update/handlers.js')).GOODS_UPDATE_HANDLERS.stock)
  );
  const titleCommand = goodsUpdate
    .command('title')
    .description('修改标题')
    .requiredOption('--goods-id <id>', '商品 ID', goodsIdArg)
    .requiredOption('--title <text>', '新标题')
    .option('--confirm', '确认执行（默认 dry-run）');
  preserveParseErrorCommand(titleCommand);
  wireAction(
    titleCommand,
    'goods.update.title',
    lazyCommand(async () => (await import('../goods/update/handlers.js')).GOODS_UPDATE_HANDLERS.title)
  );
  const batchCommand = goodsUpdate
    .command('batch')
    .description('批量编辑（JSON 输入）')
    .requiredOption(
      '--changes <json>',
      '变更列表 JSON: [{"goods_id":1001,"field":"price_yuan","value":29.9,"sku_id":"456","single_price_yuan":39.9,"market_price_yuan":49.9}]（field: status|price_yuan|stock|title；改价需 sku_id 与 single_price_yuan，market_price_yuan 可选，同商品多 SKU 自动合并为 1 次请求）',
    )
    .option('--confirm', '确认执行（默认 dry-run）');
  preserveParseErrorCommand(batchCommand);
  validateParsedOptions(batchCommand, async (options) => {
    const { validateBatchUpdateOptions } = await import('../goods/update/batch.js');
    validateBatchUpdateOptions(options);
  });
  wireAction(
    batchCommand,
    'goods.update.batch',
    lazyCommand(async () => (await import('../goods/update/batch.js')).run)
  );
}

function registerPublishing(goods, wireAction) {
  const publishCommand = goods
    .command('publish')
    .description('从 PDD 商品链接或结构化货源 JSON（本地文件或 stdin）上货（默认创建草稿，--confirm 提交发布）')
    .addOption(new Option('--url <url>', '源商品链接或纯数字 goods_id（与 --source-file 互斥）').conflicts('sourceFile'))
    .addOption(new Option('--source-file <file|->', '结构化货源 JSON 文件路径（按当前工作目录解析）或 -（从 stdin 读取，与 --url 互斥）').conflicts('url'))
    .option('--confirm', '直接提交发布（默认仅创建草稿）')
    .option('--cost-template <id>', '运费模板 ID（默认取第一个）');
  preserveParseErrorCommand(publishCommand);
  validateParsedOptions(publishCommand, ({ url, sourceFile }) => {
    const hasUrl = typeof url === 'string' && url.trim() !== '';
    const hasSourceFile = typeof sourceFile === 'string' && sourceFile.trim() !== '';
    if (!hasUrl && !hasSourceFile) {
      throw new InvalidArgumentError('必须提供 --url 或 --source-file 参数之一');
    }
  });
  wireAction(publishCommand, 'goods.publish', lazyCommand(async () => (await import('../goods/publish.js')).run));

  wireAction(
    goods
      .command('templates')
      .description('查看可用运费模板（获取 ID 用于 --cost-template）'),
    'goods.templates',
    lazyCommand(async () => (await import('../goods/templates.js')).run)
  );
}

export function register(program, wireAction) {
  const goods = program.command('goods').description('🛍️ 商品管理');
  registerCosts(goods, wireAction);
  wireAction(withReportDays(goods.command('profit').description('商品净利润（商品推广报表口径）'), GOODS_PROFIT_REPORT)
    .option('--goods-id <id>', '按单品口径统计（仅拉取目标商品订单，summary 汇总该单品）'), 'goods.profit',
  lazyCommand(async () => (await import('../goods/profit.js')).run));
  registerReads(goods, wireAction);
  const goodsUpdate = goods.command('update').description('商品编辑（写操作，需 --confirm 确认）');
  registerStatusAndPrice(goodsUpdate, wireAction);
  registerOtherUpdates(goodsUpdate, wireAction);
  registerPublishing(goods, wireAction);
  registerDraft(goods, wireAction);
}
