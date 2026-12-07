// 🛍️ Goods 分组注册：读操作 + update 写操作子组 + publish/templates（design D-3）
import { InvalidArgumentError, Option } from 'commander';
import * as list from '../goods/list.js';
import * as segment from '../goods/segment.js';
import * as updateStatus from '../goods/update/status.js';
import * as updatePrice from '../goods/update/price.js';
import * as updateStock from '../goods/update/stock.js';
import * as updateTitle from '../goods/update/title.js';
import * as updateBatch from '../goods/update/batch.js';
import * as publish from '../goods/publish.js';
import * as sourceFetch from '../goods/source/fetch.js';
import * as templates from '../goods/templates.js';
import * as costList from '../goods/cost/list.js';
import * as costSet from '../goods/cost/set.js';
import * as costRemove from '../goods/cost/remove.js';
import * as costImport from '../goods/cost/import.js';
import * as profit from '../goods/profit.js';
import * as traffic from '../goods/traffic.js';
import * as receipt from '../goods/receipt.js';
import * as reviews from '../goods/reviews.js';
import {
  goodsIdArg, goodsIdListArg, integerArg, preserveParseErrorCommand, starsArg, validateParsedOptions, withReportDays,
} from '../option-parsers.js';
import { GOODS_REVIEWS_REPORT } from '../../services/reviews.js';
import { GOODS_TRAFFIC_REPORT } from '../../services/goods-traffic.js';
import { GOODS_PROFIT_REPORT } from '../../services/goods-profit.js';
import { DEFAULT_RECEIPT_CALIBER, GOODS_PRICE_MAX_PAGE_SIZE, RECEIPT_CALIBERS, describeReceiptCalibers }
  from '../../services/goods-receipt.js';

function registerCosts(goods, wireAction) {
  const costs = goods.command('cost').description('本地商品成本（写入需 --confirm）');
  wireAction(costs.command('list').option('--goods-id <id>', '商品 ID'), 'goods.cost.list', costList.run);
  wireAction(costs.command('set').requiredOption('--goods-id <id>', '商品 ID').option('--spec <text>', '精确规格文本')
    .requiredOption('--purchase-yuan <yuan>', '每件货本（元）').requiredOption('--packaging-yuan <yuan>', '每单包材（元）')
    .requiredOption('--courier-yuan <yuan>', '每单快递（元）')
    .option('--technical-service-yuan <yuan>', '每单技术服务费（元）').option('--confirm', '确认保存，默认预演'),
  'goods.cost.set', costSet.run);
  wireAction(costs.command('remove').requiredOption('--goods-id <id>', '商品 ID')
    .option('--spec <text>', '仅删除此规格；缺省仅删除默认行').option('--confirm', '确认删除，默认预演'),
  'goods.cost.remove', costRemove.run);
  wireAction(costs.command('import <file>').description('导入 JSON 成本记录').option('--confirm', '确认导入，默认预演'),
    'goods.cost.import', costImport.run);
}

function registerReads(goods, wireAction) {
  wireAction(withReportDays(goods.command('traffic').description('商品区间流量与推广直接成交拆分'), GOODS_TRAFFIC_REPORT)
    .option('--goods-id <id>', '商品 ID'), 'goods.traffic', traffic.run);
  wireAction(withReportDays(goods.command('reviews').description('评价明细（默认保留实质内容与中差评，支持 --all 与 --min-length，可按商品与星级筛选）'),
    GOODS_REVIEWS_REPORT)
    .option('--goods-id <id>', '商品 ID，缺省为全店', goodsIdArg)
    .option('--stars <list>', '星级筛选，1–5 逗号分隔，缺省为全部星级', starsArg)
    .addOption(new Option('--all', '跳过内容过滤，返回全部评价').conflicts('minLength'))
    .addOption(new Option('--min-length <n>', '仅保留清洗后主评或追评有效字数不少于指定值的评价（与 --all 互斥）')
      .argParser(integerArg(1)).conflicts('all')),
  'goods.reviews', reviews.run);
  wireAction(goods.command('receipt').description('SKU 预估实收（平台报告值，按商家出资口径）')
    .option('--goods-id <id>', '商品 ID，可重复或逗号分隔', goodsIdListArg)
    .option('--page <n>', '页码', integerArg(1), 1)
    .option('--size <n>', `每页商品数（1–${GOODS_PRICE_MAX_PAGE_SIZE}）`, integerArg(1, GOODS_PRICE_MAX_PAGE_SIZE),
      GOODS_PRICE_MAX_PAGE_SIZE)
    .addOption(new Option('--caliber <name>', `商家出资口径：${describeReceiptCalibers()}`)
      .choices(Object.keys(RECEIPT_CALIBERS)).default(DEFAULT_RECEIPT_CALIBER)),
  'goods.receipt', receipt.run);
  const listCommand = goods
    .command('list')
    .description('商品列表（加 --low-stock 筛选低库存/缺货商品并展开规格）')
    .option('--page <n>', '页码', integerArg(1), 1)
    .option('--size <n>', '每页数量（默认 10；--low-stock 模式默认 50）', integerArg(1))
    .option('--status <s>', '状态筛选：onsale | offline', 'onsale')
    .option('--with-skus', '展开每个商品的 SKU 规格明细（含编码与库存）', false)
    .option('--low-stock [threshold]', '仅筛选低库存/缺货商品（总库存或任一在售规格 ≤ 阈值，默认 10；自动展开规格）', integerArg(0));
  preserveParseErrorCommand(listCommand);
  wireAction(listCommand, 'goods.list', list.run);
  wireAction(
    goods
      .command('segment')
      .description('商品销量与库存统计')
      .option('--days <n>', '销量统计窗口天数', (value) => Number(value), 30)
      .option('--size <n>', '商品分页大小', integerArg(1), 50)
      .option('--max-pages <n>', '最大商品页数', integerArg(1), 10)
      .option('--no-promo', '跳过推广 ROI 数据'),
    'goods.segment',
    segment.run
  );
}

function registerStatusAndPrice(goodsUpdate, wireAction) {
  wireAction(
    goodsUpdate
      .command('status')
      .description('上下架')
      .requiredOption('--goods-id <id>', '商品 ID', (value) => Number(value))
      .requiredOption('--status <s>', '目标状态: onsale | offline')
      .option('--confirm', '确认执行（默认 dry-run）'),
    'goods.update.status',
    updateStatus.run
  );
  wireAction(
    goodsUpdate
      .command('price')
      .description('修改价格')
      .requiredOption('--goods-id <id>', '商品 ID', (value) => Number(value))
      .requiredOption('--price-yuan <yuan>', '价格（元，最多 2 位小数，例如 29.9）')
      .option('--sku-id <id>', 'SKU ID（可选）')
      .option('--confirm', '确认执行（默认 dry-run）'),
    'goods.update.price',
    updatePrice.run
  );
}

function registerOtherUpdates(goodsUpdate, wireAction) {
  wireAction(
    goodsUpdate
      .command('stock')
      .description('修改库存')
      .requiredOption('--goods-id <id>', '商品 ID', (value) => Number(value))
      .requiredOption('--quantity <n>', '库存数量', (value) => Number(value))
      .option('--sku-id <id>', 'SKU ID（可选）')
      .option('--confirm', '确认执行（默认 dry-run）'),
    'goods.update.stock',
    updateStock.run
  );
  wireAction(
    goodsUpdate
      .command('title')
      .description('修改标题')
      .requiredOption('--goods-id <id>', '商品 ID', (value) => Number(value))
      .requiredOption('--title <text>', '新标题')
      .option('--confirm', '确认执行（默认 dry-run）'),
    'goods.update.title',
    updateTitle.run
  );
  wireAction(
    goodsUpdate
      .command('batch')
      .description('批量编辑（JSON 输入）')
      .requiredOption('--changes <json>', '变更列表 JSON: [{"goods_id":1001,"field":"price_yuan","value":29.9}]（field: status|price_yuan|stock|title，价格单位为元）')
      .option('--confirm', '确认执行（默认 dry-run）'),
    'goods.update.batch',
    updateBatch.run
  );
}

function registerPublishing(goods, wireAction) {
  const publishCommand = goods
    .command('publish')
    .description('从 PDD 商品链接或本地结构化货源 JSON 文件上货（默认创建草稿，--confirm 提交发布）')
    .addOption(new Option('--url <url>', '源商品链接或纯数字 goods_id（与 --source-file 互斥）').conflicts('sourceFile'))
    .addOption(new Option('--source-file <file>', '本地结构化货源 JSON 文件路径（按当前工作目录解析，与 --url、--source-headed 互斥）').conflicts(['url', 'sourceHeaded']))
    .addOption(new Option('--source-headed', '仅以有头独立浏览器执行消费端源商品抓取（商家后台保持默认运行模式，与 --source-file 互斥）').conflicts('sourceFile'))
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
  wireAction(publishCommand, 'goods.publish', publish.run);

  wireAction(
    goods
      .command('templates')
      .description('查看可用运费模板（获取 ID 用于 --cost-template）'),
    'goods.templates',
    templates.run
  );
}

function registerSource(goods, wireAction) {
  const goodsSource = goods.command('source').description('消费端源商品抓取与导出（无需商家登录）');
  const fetchCommand = goodsSource
    .command('fetch')
    .description('独立抓取拼多多消费端源商品数据并写入临时缓存（可选导出 v4 结构化 JSON）')
    .requiredOption('--url <url>', '源商品链接或纯数字 goods_id')
    .option('--out <file>', '导出标准 v4 结构化货源 JSON 文件（.json，按当前工作目录解析）');
  fetchCommand.exitOverride((error) => {
    if (error?.code && String(error.code).startsWith('commander.')) {
      error.commandName = 'goods.source.fetch';
    }
    throw error;
  });
  wireAction(fetchCommand, 'goods.source.fetch', sourceFetch.run);
}

export function register(program, wireAction) {
  const goods = program.command('goods').description('🛍️ 商品管理');
  registerCosts(goods, wireAction);
  wireAction(withReportDays(goods.command('profit').description('商品净利润（商品推广报表口径）'), GOODS_PROFIT_REPORT)
    .option('--goods-id <id>', '只筛商品列表，全店合计保持原样'), 'goods.profit', profit.run);
  registerReads(goods, wireAction);
  const goodsUpdate = goods.command('update').description('商品编辑（写操作，需 --confirm 确认）');
  registerStatusAndPrice(goodsUpdate, wireAction);
  registerOtherUpdates(goodsUpdate, wireAction);
  registerSource(goods, wireAction);
  registerPublishing(goods, wireAction);
}
