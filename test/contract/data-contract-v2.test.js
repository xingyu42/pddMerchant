import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertDataContractV2 } from '../helpers/data-contract.js';
import { discoverRegisteredCommands } from '../helpers/registered-commands.js';
import { runCliAsync } from '../helpers/isolated-cli.js';
import {
  createAccounts, createFactFixtures, createPublishFixtures, createSyntheticPublishSource, createUpstreamGoods, createExperienceFixtures,
  createSaleQualityFixtures, createCustomerServiceFixtures, createReviewFixtures, createTrafficFixtures, createGoodsTrafficFixtures,
  createGoodsReceiptFixtures, allCaliberReceiptGoods, createAfterSalesFixtures, createUpstreamOrderDetail,
  createOrderTrackFixtures,
} from '../fixtures/test-data.js';
import { ACCOUNT_VIEW_FIELDS, ACCOUNT_REMOVED_VIEW_FIELDS } from '../../src/services/views/account.js';
import { CONFIG_FIELD_VIEW_FIELDS } from '../../src/services/views/config.js';
import { SHOP_VIEW_FIELDS } from '../../src/services/views/shops.js';
import { ORDER_DETAIL_VIEW_FIELDS, ORDER_VIEW_FIELDS, ORDER_REGIONS_FIELDS, ORDER_REGION_ITEM_FIELDS } from '../../src/services/views/order.js';
import {
  AFTER_SALES_CASE_FIELDS, AFTER_SALES_CASE_WITH_DELIVERY_FIELDS, AFTER_SALES_DELIVERY_SUMMARY_FIELDS,
  REASON_SUMMARY_FIELDS, AFTER_SALES_WINDOW_FIELDS, AFTER_SALES_FILTER_FIELDS,
} from '../../src/services/views/after-sales.js';
import {
  ORDER_DETAIL_TRACK_FIELDS, FORWARD_TRACK_FIELDS, REVERSE_TRACK_CASE_FIELDS, TRACE_NODE_FIELDS,
} from '../../src/services/views/logistics.js';
import {
  COST_TEMPLATE_VIEW_FIELDS, GOODS_LIST_SKU_FIELDS, GOODS_LIST_WITH_SKUS_ITEM_FIELDS,
  GOODS_PROMOTION_VIEW_FIELDS, GOODS_STOCK_ITEM_FIELDS, GOODS_STOCK_SKU_FIELDS, GOODS_VIEW_FIELDS,
} from '../../src/services/views/goods.js';
import { PUBLISH_VIEW_FIELDS, SOURCE_FETCH_VIEW_FIELDS } from '../../src/services/views/goods-publish.js';
import { GOODS_SEGMENT_ITEM_FIELDS } from '../../src/services/goods-segmentation.js';
import { PROMO_ROI_ITEM_FIELDS, PROMO_TOTALS_FIELDS } from '../../src/services/views/promo.js';
import { STALE_SAMPLE_FIELDS } from '../../src/services/views/diagnose.js';
import { DAEMON_STATUS_VIEW_FIELDS } from '../../src/services/views/daemon.js';
import { runDaemonContract, runDaemonLinkContract } from '../helpers/daemon-cli.js';
import { runCostContract, runProfitContract } from '../helpers/goods-cost-cli.js';
import { GOODS_COST_ENTRY_FIELDS } from '../../src/services/views/goods-cost.js';
import { GOODS_PROFIT_ITEM_FIELDS, GOODS_PROFIT_SUMMARY_FIELDS, GOODS_PROFIT_QUALITY_FIELDS } from '../../src/services/views/goods-profit.js';
import { EXPERIENCE_INDICATOR_FIELDS, EXPERIENCE_TREND_ITEM_FIELDS,
  EXPERIENCE_SNAPSHOT_FIELDS } from '../../src/services/views/experience.js';
import {
  SALE_QUALITY_SNAPSHOT_FIELDS, SALE_QUALITY_TREND_SUMMARY_FIELDS,
  SALE_QUALITY_TREND_ITEM_FIELDS, SALE_QUALITY_TOP_GOODS_FIELDS,
} from '../../src/services/views/sale-quality.js';
import { CS_SUMMARY_FIELDS, CS_TREND_ITEM_FIELDS, CS_SALES_FIELDS, CS_SALES_SUMMARY_FIELDS,
  CS_SALES_TREND_ITEM_FIELDS, CS_TODAY_FIELDS, CS_TODAY_HOURLY_FIELDS } from '../../src/services/views/customer-service.js';
import { REVIEW_TAG_FIELDS, ISSUE_TYPE_FIELDS, REVIEW_FIELDS, GOODS_REVIEWS_FILTER_FIELDS,
  GOODS_SCORES_FIELDS, GOODS_SCORE_FIELDS } from '../../src/services/views/reviews.js';
import { TRAFFIC_ITEM_FIELDS, TRAFFIC_SUMMARY_FIELDS, TRAFFIC_TODAY_FIELDS,
  TRAFFIC_TODAY_HOURLY_FIELDS } from '../../src/services/views/traffic.js';
import { GOODS_TRAFFIC_ITEM_FIELDS, GOODS_TRAFFIC_TODAY_OVERVIEW_FIELDS,
  GOODS_TRAFFIC_TODAY_SINGLE_FIELDS, GOODS_TRAFFIC_TODAY_HOURLY_FIELDS } from '../../src/services/views/goods-traffic.js';
import { GOODS_RECEIPT_ITEM_FIELDS, GOODS_RECEIPT_SKU_FIELDS, GOODS_RECEIPT_SINGLE_FIELDS, GOODS_RECEIPT_MULTI_FIELDS,
  GOODS_RECEIPT_DISCOUNT_FIELDS } from '../../src/services/views/goods-receipt.js';
import { RUN_RESULT_ITEM_FIELDS, RUN_SUMMARY_FIELDS, RUN_VIEW_FIELDS } from '../../src/services/views/run.js';

// 两件商品：101 有销量，102 有库存但无销量（零销量样本非空，供 stale_sample 白名单校验）
function staleGoodsFixtures() {
  return {
    ...createFactFixtures(),
    'endpoints/goods.list.json': { success: true, result: { total: 2, goods_list: [
      createUpstreamGoods(),
      createUpstreamGoods({ goods_id: 102, goods_name: 'Cup', quantity: 5, sold_quantity_for_thirty_days: 0 }),
    ] } },
  };
}

const PROMO_ENTITIES = { 'items[]': PROMO_ROI_ITEM_FIELDS, totals: PROMO_TOTALS_FIELDS };

const GOODS_ENTITIES = { 'items[]': GOODS_VIEW_FIELDS, 'items[].promotion': GOODS_PROMOTION_VIEW_FIELDS };

const GOODS_WITH_SKUS_ENTITIES = {
  'items[]': GOODS_LIST_WITH_SKUS_ITEM_FIELDS,
  'items[].promotion': GOODS_PROMOTION_VIEW_FIELDS,
  'items[].skus[]': GOODS_LIST_SKU_FIELDS,
};

const GOODS_STOCK_ENTITIES = { 'items[]': GOODS_STOCK_ITEM_FIELDS, 'items[].promotion': GOODS_PROMOTION_VIEW_FIELDS,
  'items[].skus[]': GOODS_STOCK_SKU_FIELDS };

function lowStockFixtures() {
  return {
    'endpoints/goods.list.json': { success: true, result: { total: 3, goods_list: [
      createUpstreamGoods({ quantity: 0 }),
      createUpstreamGoods({ goods_id: 102, quantity: 5 }),
      createUpstreamGoods({ goods_id: 103, quantity: 20 }),
    ] } },
  };
}

// 输出契约 v2 守卫（design.md §6）：全部注册命令的成功路径 data 必须满足 v2 规则。
// 命令清单从 src/commands/registry/ 动态收集 —— 新增命令未覆盖即失败。

const projectRoot = new URL('../../', import.meta.url);


// v2 用例：{ command, envelopeCommand?, args, fixtures?, registry?, authState?, freeKeyPaths?, entityFields? }；
// 同一命令可有多个用例（如 dry-run）。`login --consumer` 的 envelope command 为 'login.consumer'，
// 以 command: 'login' 的附加用例覆盖。
const VALID_AUTH_STATE = { cookies: [{ name: 'PASS_ID', value: 'synthetic' }], origins: [] };

const GOODS_RECEIPT_ENTITY_FIELDS = { 'items[]': GOODS_RECEIPT_ITEM_FIELDS, 'items[].skus[]': GOODS_RECEIPT_SKU_FIELDS,
  'items[].skus[].single': GOODS_RECEIPT_SINGLE_FIELDS, 'items[].skus[].multi': GOODS_RECEIPT_MULTI_FIELDS,
  'items[].skus[].single.discounts[]': GOODS_RECEIPT_DISCOUNT_FIELDS,
  'items[].skus[].multi.discounts[]': GOODS_RECEIPT_DISCOUNT_FIELDS };

const AFTER_SALES_ENTITY_FIELDS = {
  '': ['headline', 'window', 'filters', 'total', 'fetched_count', 'truncated', 'reason_summary', 'items', 'hints', 'mall_id'],
  'items[]': AFTER_SALES_CASE_FIELDS,
  'reason_summary[]': REASON_SUMMARY_FIELDS,
  window: AFTER_SALES_WINDOW_FIELDS,
  filters: AFTER_SALES_FILTER_FIELDS,
};

const RUN_ENTITY_FIELDS = {
  '': RUN_VIEW_FIELDS,
  'results[]': RUN_RESULT_ITEM_FIELDS,
  summary: RUN_SUMMARY_FIELDS,
};

const V2_CASES = [
  { command: 'diagnose.traffic', args: ['diagnose', 'traffic'], fixtures: createTrafficFixtures(),
    entityFields: { 'items[]': TRAFFIC_ITEM_FIELDS, summary: TRAFFIC_SUMMARY_FIELDS,
      today: TRAFFIC_TODAY_FIELDS, 'today.hourly[]': TRAFFIC_TODAY_HOURLY_FIELDS } },
  { command: 'goods.traffic', args: ['goods', 'traffic'], fixtures: createGoodsTrafficFixtures(),
    entityFields: { 'items[]': GOODS_TRAFFIC_ITEM_FIELDS, today: GOODS_TRAFFIC_TODAY_OVERVIEW_FIELDS } },
  { command: 'goods.traffic', args: ['goods', 'traffic', '--goods-id', '101'], fixtures: createGoodsTrafficFixtures(),
    entityFields: { 'items[]': GOODS_TRAFFIC_ITEM_FIELDS, today: GOODS_TRAFFIC_TODAY_SINGLE_FIELDS,
      'today.hourly[]': GOODS_TRAFFIC_TODAY_HOURLY_FIELDS } },
  { command: 'goods.receipt', args: ['goods', 'receipt'], fixtures: createGoodsReceiptFixtures(),
    entityFields: GOODS_RECEIPT_ENTITY_FIELDS },
  { command: 'goods.receipt', args: ['goods', 'receipt', '--caliber', 'all'],
    fixtures: createGoodsReceiptFixtures({ total: 1, goods: allCaliberReceiptGoods() }),
    entityFields: GOODS_RECEIPT_ENTITY_FIELDS,
    checkData: (data) => assert.equal(data.caliber, '商家出资所有优惠') },
  { command: 'diagnose.customer-service', args: ['diagnose', 'customer-service'], fixtures: createCustomerServiceFixtures(),
    entityFields: { summary: CS_SUMMARY_FIELDS, 'trend.items[]': CS_TREND_ITEM_FIELDS,
      sales: CS_SALES_FIELDS, 'sales.summary': CS_SALES_SUMMARY_FIELDS,
      'sales.trend.items[]': CS_SALES_TREND_ITEM_FIELDS,
      today: CS_TODAY_FIELDS, 'today.hourly[]': CS_TODAY_HOURLY_FIELDS } },
  { command: 'diagnose.reviews', args: ['diagnose', 'reviews'], fixtures: createReviewFixtures(),
    entityFields: { 'keyword_tags.positive[]': REVIEW_TAG_FIELDS, 'keyword_tags.negative[]': REVIEW_TAG_FIELDS,
      'issue_types[]': ISSUE_TYPE_FIELDS, 'negative_reviews.items[]': REVIEW_FIELDS,
      goods_scores: GOODS_SCORES_FIELDS, 'goods_scores.items[]': GOODS_SCORE_FIELDS } },
  { command: 'goods.reviews', args: ['goods', 'reviews'], fixtures: createReviewFixtures(),
    entityFields: { 'items[]': REVIEW_FIELDS, filter: GOODS_REVIEWS_FILTER_FIELDS },
    checkData: (data) => assert.deepEqual(data.filter, { mode: '实质内容', min_length: 1 }) },
  { command: 'goods.reviews', args: ['goods', 'reviews', '--all'], fixtures: createReviewFixtures(),
    entityFields: { 'items[]': REVIEW_FIELDS, filter: GOODS_REVIEWS_FILTER_FIELDS },
    checkData: (data) => assert.deepEqual(data.filter, { mode: '全部', min_length: null }) },
  { command: 'goods.reviews', args: ['goods', 'reviews', '--min-length', '2'], fixtures: createReviewFixtures(),
    entityFields: { 'items[]': REVIEW_FIELDS, filter: GOODS_REVIEWS_FILTER_FIELDS },
    checkData: (data) => assert.deepEqual(data.filter, { mode: '最小字数', min_length: 2 }) },
  { command: 'diagnose.experience', args: ['diagnose', 'experience'], fixtures: createExperienceFixtures(),
    entityFields: { snapshot: EXPERIENCE_SNAPSHOT_FIELDS, 'indicators[]': EXPERIENCE_INDICATOR_FIELDS,
      'trend.items[]': EXPERIENCE_TREND_ITEM_FIELDS } },
  { command: 'diagnose.after-sales', args: ['diagnose', 'after-sales'], fixtures: createSaleQualityFixtures(),
    entityFields: {
      snapshot: SALE_QUALITY_SNAPSHOT_FIELDS,
      'trend.summary': SALE_QUALITY_TREND_SUMMARY_FIELDS,
      'trend.items[]': SALE_QUALITY_TREND_ITEM_FIELDS,
      'top_goods[]': SALE_QUALITY_TOP_GOODS_FIELDS,
    } },
  { command: 'goods.profit', args: ['goods', 'profit'], execute: runProfitContract,
    entityFields: { 'items[]': GOODS_PROFIT_ITEM_FIELDS, summary: GOODS_PROFIT_SUMMARY_FIELDS,
      'summary.data_quality': GOODS_PROFIT_QUALITY_FIELDS } },
  { command: 'goods.cost.list', args: ['goods', 'cost', 'list'], execute: () => runCostContract('list'),
    entityFields: { 'items[]': GOODS_COST_ENTRY_FIELDS } },
  { command: 'goods.cost.set', args: ['goods', 'cost', 'set'], execute: () => runCostContract('set'),
    entityFields: { entry: GOODS_COST_ENTRY_FIELDS } },
  { command: 'goods.cost.remove', args: ['goods', 'cost', 'remove'], execute: () => runCostContract('remove') },
  { command: 'goods.cost.import', args: ['goods', 'cost', 'import'], execute: () => runCostContract('import'),
    entityFields: { 'items[]': GOODS_COST_ENTRY_FIELDS } },
  { command: 'daemon.link', args: ['daemon', 'link'], execute: runDaemonLinkContract,
    entityFields: { '': ['headline', 'url', 'expires_at'] } },
  { command: 'daemon.start', args: ['daemon', 'start'], execute: () => runDaemonContract('start') },
  { command: 'daemon.stop', args: ['daemon', 'stop'], execute: () => runDaemonContract('stop') },
  { command: 'daemon.restart', args: ['daemon', 'restart'], execute: () => runDaemonContract('restart') },
  { command: 'daemon.status', args: ['daemon', 'status'], execute: () => runDaemonContract('status'),
    entityFields: { '': DAEMON_STATUS_VIEW_FIELDS } },
  { command: 'daemon.run', args: ['daemon', 'run'], execute: () => runDaemonContract('run') },
  { command: 'shops.list', args: ['shops', 'list'], entityFields: { 'items[]': SHOP_VIEW_FIELDS } },
  {
    command: 'account.list',
    args: ['account', 'list'],
    accounts: createAccounts(),
    entityFields: { 'items[]': ACCOUNT_VIEW_FIELDS },
    checkData(data) {
      for (const item of data.items) {
        assert.equal(item.has_password, false);
        assert.equal(item.password_relogin_status, null);
      }
    },
  },
  { command: 'account.remove', args: ['account', 'remove', '--slug', 'shop-b'], accounts: createAccounts(),
    entityFields: { '': ACCOUNT_REMOVED_VIEW_FIELDS } },
  { command: 'account.default', args: ['account', 'default', '--slug', 'shop-b'], accounts: createAccounts() },
  {
    command: 'config.show',
    args: ['config', 'show'],
    freeKeyPaths: ['fields'],
    entityFields: { 'fields.*': CONFIG_FIELD_VIEW_FIELDS },
  },
  { command: 'config.validate', args: ['config', 'validate'] },
  { command: 'login', args: ['login', '--qr'] },
  { command: 'login', envelopeCommand: 'login.consumer', args: ['login', '--consumer', '--qr'] },
  {
    command: 'doctor', args: ['doctor'], authState: VALID_AUTH_STATE,
    entityFields: {
      password_relogin: ['has_password', 'status'],
      'accounts[]': ['slug', 'display_name', 'auth_file', 'has_password', 'password_relogin_status'],
    },
    checkData(data) {
      assert.deepEqual(data.password_relogin, { has_password: false, status: null });
      for (const account of data.accounts) {
        assert.equal(account.has_password, false);
        assert.equal(account.password_relogin_status, null);
      }
    },
  },
  {
    // 批量 envelope：accounts 以账号 slug 为键，各账号 data 为命令自身的 v2 data
    command: 'orders.stats',
    args: ['orders', 'stats', '--all-accounts'],
    fixtures: createFactFixtures(),
    accounts: createAccounts(),
    freeKeyPaths: ['accounts', 'accounts.*.data.local.status_distribution'],
  },
  {
    command: 'orders.list',
    args: ['orders', 'list'],
    fixtures: createFactFixtures(),
    entityFields: { 'items[]': ORDER_VIEW_FIELDS },
  },
  {
    command: 'orders.list',
    args: ['orders', 'list', '--status', 'pending_ship'],
    fixtures: createFactFixtures(),
    entityFields: { 'items[]': ORDER_VIEW_FIELDS },
  },
  {
    command: 'orders.detail',
    args: ['orders', 'detail', '--sn', 'SYN-DETAIL'],
    fixtures: createFactFixtures(),
    entityFields: { order: ORDER_DETAIL_VIEW_FIELDS },
    checkData: (data) => {
      assert.deepEqual(data.after_sales_cases, []);
      assert.deepEqual(data.hints, []);
    },
  },
  {
    command: 'orders.detail',
    args: ['orders', 'detail', '--sn', 'SYN-AFTER-SALES-ORDER'],
    fixtures: {
      ...createAfterSalesFixtures(),
      'endpoints/orders.detail.json': { success: true, result: createUpstreamOrderDetail({
        order_sn: 'SYN-AFTER-SALES-ORDER', after_sales_status: '退款成功', after_sales_status_code: 5,
      }) },
    },
    entityFields: { order: ORDER_DETAIL_VIEW_FIELDS, 'after_sales_cases[]': AFTER_SALES_CASE_FIELDS },
    checkData: (data) => assert.equal(data.after_sales_cases.length, 1),
  },
  ...[
    [],
    ['--since', '2023-11-15', '--until', '2023-11-15'],
    ['--sn', 'SYN-AFTER-SALES-ORDER', '--status', 'refunded', '--type', 'return_refund'],
  ].map((options) => ({
    command: 'orders.after-sales',
    args: ['orders', 'after-sales', ...options],
    fixtures: createAfterSalesFixtures(),
    entityFields: AFTER_SALES_ENTITY_FIELDS,
  })),
  {
    command: 'orders.stats',
    args: ['orders', 'stats'],
    fixtures: createFactFixtures(),
    freeKeyPaths: ['local.status_distribution'],
  },
  {
    command: 'orders.stats',
    args: ['orders', 'stats', '--with-regions'],
    fixtures: createFactFixtures(),
    freeKeyPaths: ['local.status_distribution'],
    entityFields: { regions: ORDER_REGIONS_FIELDS, 'regions.items[]': ORDER_REGION_ITEM_FIELDS },
  },
  { command: 'goods.list', args: ['goods', 'list'], fixtures: createFactFixtures(), entityFields: GOODS_ENTITIES },
  { command: 'goods.list', args: ['goods', 'list', '--with-skus'], fixtures: createFactFixtures(), entityFields: GOODS_WITH_SKUS_ENTITIES },
  { command: 'goods.list', args: ['goods', 'list', '--low-stock'], fixtures: lowStockFixtures(), entityFields: GOODS_STOCK_ENTITIES },
  {
    command: 'goods.segment',
    args: ['goods', 'segment'],
    fixtures: createFactFixtures(),
    entityFields: { 'items[]': GOODS_SEGMENT_ITEM_FIELDS },
  },
  {
    command: 'goods.templates',
    args: ['goods', 'templates'],
    fixtures: createFactFixtures(),
    entityFields: { 'items[]': COST_TEMPLATE_VIEW_FIELDS },
  },
  {
    command: 'goods.source.fetch',
    args: ['goods', 'source', 'fetch', '--url', '123456'],
    fixtures: { ...createFactFixtures(), ...createPublishFixtures() },
    entityFields: { '': SOURCE_FETCH_VIEW_FIELDS },
    checkData: (data) => {
      assert.equal(data.source_goods_id, '123456');
      assert.equal(data.cache_hit, false);
      assert.equal(data.cached, true);
      assert.equal(data.sku_count, 2);
      assert.equal(data.min_group_price_yuan, 14.7);
      assert.equal(data.max_group_price_yuan, 16);
      assert.equal(data.reference_price_yuan, 59);
      assert.equal(data.exported_file, null);
    },
  },
  {
    command: 'goods.publish',
    args: ['goods', 'publish', '--url', '123456'],
    fixtures: { ...createFactFixtures(), ...createPublishFixtures() },
    entityFields: { '': PUBLISH_VIEW_FIELDS },
    checkData: (data) => {
      assert.equal(data.status, '草稿');
      assert.equal(data.category_path, '服饰 > 女装 > T恤');
      assert.deepEqual(data.property_mapping, { mapped_count: 2, skipped_count: 0 });
      assert.equal(data.sku_preview_count, 2);
      assert.equal(data.image_transform_enabled, false);
    },
  },
  {
    command: 'goods.publish',
    args: ['goods', 'publish', '--url', '123456', '--confirm'],
    fixtures: { ...createFactFixtures(), ...createPublishFixtures() },
    entityFields: { '': PUBLISH_VIEW_FIELDS },
    checkData: (data) => {
      assert.equal(data.status, '已提交');
      assert.equal(data.category_path, '服饰 > 女装 > T恤');
      assert.deepEqual(data.property_mapping, { mapped_count: 2, skipped_count: 0 });
      assert.equal(data.sku_preview_count, 2);
      assert.equal(data.image_transform_enabled, false);
    },
  },
  {
    command: 'goods.publish',
    args: ['goods', 'publish', '--source-file', 'source.json'],
    entityFields: { '': PUBLISH_VIEW_FIELDS },
    execute: async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pdd-v2-source-file-'));
      try {
        writeFileSync(join(dir, 'source.json'), JSON.stringify(createSyntheticPublishSource()), 'utf8');
        return await runCliAsync(['goods', 'publish', '--source-file', 'source.json'], {
          cwd: dir,
          fixtures: { ...createFactFixtures(), ...createPublishFixtures() },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    checkData: (data) => {
      assert.equal(data.status, '草稿');
      assert.equal(data.source_goods_id, '123456');
      assert.equal(data.sku_preview_count, 2);
    },
  },
  { command: 'goods.update.status', args: ['goods', 'update', 'status', '--goods-id', '101', '--status', 'offline'] },
  { command: 'goods.update.price', args: ['goods', 'update', 'price', '--goods-id', '101', '--price-yuan', '29.9'] },
  {
    command: 'goods.update.price',
    args: ['goods', 'update', 'price', '--goods-id', '101', '--price-yuan', '29.9', '--confirm'],
    fixtures: { 'endpoints/goods.update.price.json': { success: true, fail_goods_num: 0 } },
  },
  { command: 'goods.update.stock', args: ['goods', 'update', 'stock', '--goods-id', '101', '--quantity', '5'] },
  { command: 'goods.update.title', args: ['goods', 'update', 'title', '--goods-id', '101', '--title', 'Synthetic'] },
  { command: 'promo.roi', args: ['promo', 'roi'], fixtures: createFactFixtures(), entityFields: PROMO_ENTITIES },
  {
    command: 'promo.roi',
    args: ['promo', 'roi', '--by', 'channel'],
    fixtures: createFactFixtures(),
    entityFields: PROMO_ENTITIES,
  },
  {
    command: 'diagnose.shop',
    args: ['diagnose', 'shop'],
    fixtures: staleGoodsFixtures(),
    freeKeyPaths: ['dimensions.after_sales.detail.status_distribution'],
    entityFields: { 'dimensions.inventory.detail.stale_sample[]': STALE_SAMPLE_FIELDS },
  },
  {
    command: 'diagnose.shop',
    args: ['diagnose', 'shop', '--compare', '--days', '7'],
    fixtures: createFactFixtures(),
    freeKeyPaths: ['dimensions.after_sales.detail.status_distribution'],
  },
  {
    command: 'goods.update.batch',
    args: ['goods', 'update', 'batch', '--changes', JSON.stringify([{ goods_id: 101, field: 'price_yuan', value: 29.9 }])],
  },
  {
    command: 'goods.update.batch',
    args: [
      'goods', 'update', 'batch', '--confirm',
      '--changes', JSON.stringify([{ goods_id: 101, field: 'price_yuan', value: 29.9 }]),
    ],
    fixtures: { 'endpoints/goods.update.price.json': { success: true, fail_goods_num: 0 } },
  },
  {
    command: 'orders.detail',
    args: ['orders', 'detail', '--sn', 'SYN-ORDER-TRACK-1', '--with-track'],
    fixtures: createOrderTrackFixtures(),
    entityFields: {
      '': ['headline', 'order', 'after_sales_cases', 'track', 'hints', 'mall_id'],
      order: ORDER_DETAIL_VIEW_FIELDS,
      'after_sales_cases[]': AFTER_SALES_CASE_FIELDS,
      track: ORDER_DETAIL_TRACK_FIELDS,
      'track.forward': FORWARD_TRACK_FIELDS,
      'track.forward.traces[]': TRACE_NODE_FIELDS,
      'track.returns[]': REVERSE_TRACK_CASE_FIELDS,
      'track.returns[].traces[]': TRACE_NODE_FIELDS,
    },
    checkData: (data) => {
      assert.equal(data.track.forward.delivery_event, '已入柜/驿站待取');
      assert.equal(data.track.forward.shipping_id, '85');
      assert.equal(data.track.returns[0].reverse_shipping_id, '85');
      assert.equal(data.track.returns[0].delivery_to_return_arrived_days, 3);
      assert.equal(data.headline.length <= 4, true);
    },
  },
  {
    command: 'orders.after-sales',
    args: ['orders', 'after-sales', '--with-delivery'],
    fixtures: createOrderTrackFixtures(),
    entityFields: {
      '': ['headline', 'window', 'filters', 'total', 'fetched_count', 'truncated', 'reason_summary', 'delivery', 'items', 'hints', 'mall_id'],
      delivery: AFTER_SALES_DELIVERY_SUMMARY_FIELDS,
      'items[]': AFTER_SALES_CASE_WITH_DELIVERY_FIELDS,
      'reason_summary[]': REASON_SUMMARY_FIELDS,
      window: AFTER_SALES_WINDOW_FIELDS,
      filters: AFTER_SALES_FILTER_FIELDS,
    },
    checkData: (data) => {
      assert.equal(data.delivery.measured_cases_count, 1);
      assert.equal(data.delivery.delivered_orders_count, 1);
      assert.equal(data.items[0].delivery_to_apply_days, 1);
      assert.equal(data.items[0].delivery_source, '实时查询');
      assert.equal(data.headline.length <= 3, true);
    },
  },
  {
    command: 'run',
    args: ['run', 'orders.list', 'goods.list'],
    fixtures: createFactFixtures(),
    entityFields: RUN_ENTITY_FIELDS,
    checkData: (data) => {
      assert.deepEqual(data.summary, { total: 2, attempted: 2, succeeded: 2, failed: 0 });
      assert.deepEqual(data.results.map((item) => item.id), ['orders.list', 'goods.list']);
      assert.equal(data.mall_id, '900001');
    },
  },
  {
    command: 'run',
    args: ['run', '--plan', 'plan.json'],
    entityFields: RUN_ENTITY_FIELDS,
    execute: async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pdd-v2-run-plan-'));
      try {
        writeFileSync(join(dir, 'plan.json'), JSON.stringify({
          concurrency: 2,
          queries: [
            { id: 'pending_orders', command: 'orders.list', args: ['--status', 'pending_ship'] },
            { id: 'goods_catalog', command: 'goods.list', args: ['--size', '5'] },
          ],
        }), 'utf8');
        return await runCliAsync(['run', '--plan', 'plan.json'], {
          cwd: dir,
          fixtures: createFactFixtures(),
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    checkData: (data) => {
      assert.deepEqual(data.summary, { total: 2, attempted: 2, succeeded: 2, failed: 0 });
      assert.deepEqual(data.results.map((item) => item.id), ['pending_orders', 'goods_catalog']);
    },
  },
  {
    command: 'run',
    args: ['run', '--all-accounts', 'orders.list', 'goods.list'],
    fixtures: createFactFixtures(),
    accounts: createAccounts(),
    freeKeyPaths: ['accounts'],
    entityFields: {
      'accounts.*.data': RUN_VIEW_FIELDS,
      'accounts.*.data.results[]': RUN_RESULT_ITEM_FIELDS,
      'accounts.*.data.summary': RUN_SUMMARY_FIELDS,
    },
    checkData: (data) => {
      assert.deepEqual(data.summary, { total_accounts: 2, attempted: 2, succeeded: 2, failed: 0 });
      assert.deepEqual(Object.keys(data.accounts).sort(), ['shop-a', 'shop-b']);
    },
  },
];

// 无法在 fixture 子进程中安全运行的命令：命令 → 进程内覆盖其 v2 data 的测试文件（文件须存在且提及该命令）。
// config set / unset 会写入仓库 config/config.json，故以临时项目根目录在进程内校验。
const UNIT_COVERED = {
  'config.set': 'test/contract/config-edit-contract.test.js',
  'config.unset': 'test/contract/config-edit-contract.test.js',
};

// 待迁移清单：已清空，新增命令须加入 V2_CASES 或 UNIT_COVERED。
const PENDING_COMMANDS = new Set([]);

function coveredCommands() {
  return new Set([...V2_CASES.map((testCase) => testCase.command), ...Object.keys(UNIT_COVERED)]);
}

describe('output contract v2: registered command coverage', () => {
  it('every registered command is covered by a v2 case or listed as pending', async () => {
    const registered = await discoverRegisteredCommands();
    assert.ok(registered.length > 0, 'command discovery must not be vacuous');
    assert.equal(new Set(registered).size, registered.length, 'command names must be unique');
    const covered = coveredCommands();
    const missing = registered.filter((name) => !covered.has(name) && !PENDING_COMMANDS.has(name));
    assert.deepEqual(missing, [], 'commands without a v2 contract case');
  });

  it('pending list only names registered, uncovered commands', async () => {
    const registered = new Set(await discoverRegisteredCommands());
    const unknown = [...PENDING_COMMANDS].filter((name) => !registered.has(name));
    assert.deepEqual(unknown, [], 'PENDING_COMMANDS contains unknown commands');
    const both = [...coveredCommands()].filter((name) => PENDING_COMMANDS.has(name));
    assert.deepEqual(both, [], 'covered commands must be removed from PENDING_COMMANDS');
  });

  it('keeps the pending list empty', () => {
    assert.deepEqual([...PENDING_COMMANDS], []);
  });

  it('points every unit-covered command at an existing test that mentions it', async () => {
    const registered = new Set(await discoverRegisteredCommands());
    for (const [name, file] of Object.entries(UNIT_COVERED)) {
      assert.ok(registered.has(name), `${name} is not a registered command`);
      const path = new URL(file, projectRoot);
      assert.ok(existsSync(path), `${file} must exist`);
      assert.ok(readFileSync(path, 'utf8').includes(name), `${file} must mention ${name}`);
    }
  });

  it('every v2 case targets a registered command', async () => {
    const registered = new Set(await discoverRegisteredCommands());
    const unknown = V2_CASES.map((testCase) => testCase.command).filter((name) => !registered.has(name));
    assert.deepEqual(unknown, []);
  });
});

// 每条用例各用独立沙箱与临时 DB，互不共享状态；并发运行让 CLI 子进程分摊到多核。
describe.skipIf(V2_CASES.length === 0)('output contract v2: command data', () => {
  for (const testCase of V2_CASES) {
    it.concurrent(`${testCase.command} ${testCase.args.join(' ')}`, async () => {
      const { envelope } = testCase.execute ? await testCase.execute() : await runCliAsync(testCase.args, {
        fixtures: testCase.fixtures, accounts: testCase.accounts, authState: testCase.authState,
      });
      assert.equal(envelope.ok, true, JSON.stringify(envelope.error));
      // 用例必须真正运行其声明的命令，否则覆盖清单可被其他命令的参数冒充
      assert.equal(envelope.command, testCase.envelopeCommand ?? testCase.command);
      assertDataContractV2(envelope.data, {
        freeKeyPaths: testCase.freeKeyPaths,
        entityFields: testCase.entityFields,
      });
      testCase.checkData?.(envelope.data);
    });
  }
});
