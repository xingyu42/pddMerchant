import { sanitizeFailComment } from '../adapter/endpoints/goods.js';
import { ExitCodes, PddCliError } from '../infra/errors.js';
import { yuanFromFen } from '../infra/units.js';
import {
  submitGoodsPricePlan, updateGoodsStatus, updateGoodsStock, updateGoodsTitle,
  usageError, validateGoodsId, validatePositiveYuanField, validatePriceUpdateInput,
  validateSkuId, validateWriteValue,
} from './goods.js';
import { mallIdOf, toFiniteNumber } from './views/_shared.js';

const PRICE_AUDIT_HINT = '提交已受理，价格变更可能需要平台审核后生效；审核期间同一商品暂不能重复改价';

// field → { update, subject（headline 主语，可空）, action(value), sku（是否回显 sku_id）}
const WRITE_FIELDS = {
  status: {
    update: updateGoodsStatus, subject: '', sku: false,
    action: (value) => value,
  },
  stock: {
    update: updateGoodsStock, subject: '库存', sku: true,
    action: (value) => `改为 ${value}`,
  },
  title: {
    update: updateGoodsTitle, subject: '标题', sku: false,
    action: (value) => `改为「${value}」`,
  },
};

export const GOODS_WRITE_FIELDS = Object.freeze(['status', 'price_yuan', 'stock', 'title']);

const STATUS_ACTION_LABEL = Object.freeze({ onsale: '上架', offline: '下架' });

function echoValue(field, normalized) {
  if (field === 'status') return STATUS_ACTION_LABEL[normalized];
  return normalized;
}

function buildPriceEcho(goodsId, sku, marketFen) {
  const groupYuan = yuanFromFen(sku.group_fen);
  const singleYuan = yuanFromFen(sku.single_fen);
  return {
    goods_id: String(goodsId),
    field: 'price_yuan',
    value: groupYuan,
    price_yuan: groupYuan,
    single_price_yuan: singleYuan,
    sku_id: sku.sku_id,
    ...(marketFen !== null ? { market_price_yuan: yuanFromFen(marketFen) } : {}),
  };
}

function planGoodsWrite({ field, goodsId, value, skuId }) {
  const spec = WRITE_FIELDS[field];
  const id = validateGoodsId(goodsId);
  const normalized = validateWriteValue(field, value);
  return {
    goods_id: String(id),
    field,
    value: echoValue(field, normalized),
    ...(spec.sku ? { sku_id: skuId ?? null } : {}),
  };
}

function describePriceWrite(plan, { dryRun }) {
  const marketText = plan.market_price_yuan !== undefined
    ? `（参考价 ${plan.market_price_yuan.toFixed(2)} 元）`
    : '';
  const action = `改为拼单 ${plan.price_yuan.toFixed(2)} 元 / 单买 ${plan.single_price_yuan.toFixed(2)} 元${marketText}`;
  const target = `商品 ${plan.goods_id}（SKU ${plan.sku_id}） 价格`;
  return dryRun ? `预演：${target}将${action}，未提交` : `已提交：${target}${action}`;
}

function describeWrite(plan, { dryRun }) {
  if (plan.field === 'price_yuan') return describePriceWrite(plan, { dryRun });
  const spec = WRITE_FIELDS[plan.field];
  const sku = plan.sku_id ? `（SKU ${plan.sku_id}）` : '';
  const action = spec.action(plan.value);
  const target = `商品 ${plan.goods_id}${sku} ${spec.subject}`;
  return dryRun ? `预演：${target}将${action}，未提交` : `已提交：${target}${action}`;
}

function toWriteResultView(result) {
  return {
    success: result?.success === true,
    failed_count: toFiniteNumber(result?.fail_goods_num),
  };
}

function failureMessage(count) {
  return `平台返回 ${count} 个商品修改失败`;
}

function extractPriceFailureMessage(receipt) {
  const comment = Array.isArray(receipt?.fail_goods_list)
    ? receipt.fail_goods_list.find((entry) => entry?.fail_comment)?.fail_comment
    : '';
  return (typeof comment === 'string' && comment.trim()) || failureMessage(receipt?.fail_goods_num ?? 1);
}

function applyGoodsWrite(page, { field, goodsId, value }, ctx) {
  return WRITE_FIELDS[field].update(page, validateGoodsId(goodsId), value, ctx);
}

function buildPriceWritePlan({ goodsId, skuId, value, singlePriceYuan, marketPriceYuan }) {
  const normalized = validatePriceUpdateInput({
    goodsId,
    skus: [{ sku_id: skuId, price_yuan: value, single_price_yuan: singlePriceYuan }],
    marketPriceYuan,
  });
  return {
    normalized,
    echo: buildPriceEcho(normalized.goods_id, normalized.skus[0], normalized.market_fen),
  };
}

export async function executeGoodsWrite(ctx, { field, goodsId, value, skuId, singlePriceYuan, marketPriceYuan, confirm }) {
  const mallId = mallIdOf(ctx);
  if (field === 'price_yuan') {
    const pricePlan = buildPriceWritePlan({ goodsId, skuId, value, singlePriceYuan, marketPriceYuan });
    if (!confirm) {
      return { headline: [describeWrite(pricePlan.echo, { dryRun: true })], ...pricePlan.echo, dry_run: true, mall_id: mallId };
    }
    const receipt = await submitGoodsPricePlan(ctx.page, pricePlan.normalized, ctx);
    if (receipt?.fail_goods_num > 0) {
      const error = new PddCliError({
        code: 'E_BUSINESS',
        message: extractPriceFailureMessage(receipt),
        hint: '请根据平台返回原因调整参数或等待商品审核完成后重试',
        exitCode: ExitCodes.BUSINESS,
      });
      error.xhrCount = 1;
      throw error;
    }
    const headline = [describeWrite(pricePlan.echo, { dryRun: false }), PRICE_AUDIT_HINT];
    return {
      headline,
      ...pricePlan.echo,
      dry_run: false,
      result: { success: true, failed_count: 0 },
      mall_id: mallId,
    };
  }

  const plan = planGoodsWrite({ field, goodsId, value, skuId });
  if (!confirm) {
    return { headline: [describeWrite(plan, { dryRun: true })], ...plan, dry_run: true, mall_id: mallId };
  }
  const result = toWriteResultView(await applyGoodsWrite(ctx.page, { field, goodsId, value }, ctx));
  const headline = [describeWrite(plan, { dryRun: false })];
  if (result.failed_count > 0) headline.push(failureMessage(result.failed_count));
  return { headline, ...plan, dry_run: false, result, mall_id: mallId };
}

function batchExitCode(succeeded, failed) {
  if (failed === 0) return ExitCodes.OK;
  return succeeded > 0 ? ExitCodes.PARTIAL : ExitCodes.BUSINESS;
}

function assertNoInterleaving(priceGroups, nonPriceIndicesByGoods) {
  for (const group of priceGroups.values()) {
    if (group.indices.length < 2) continue;
    const otherIndices = nonPriceIndicesByGoods.get(group.goods_id) ?? [];
    const interleaved = otherIndices.find((idx) => idx > group.firstIndex && idx < group.lastIndex);
    if (interleaved !== undefined) {
      throw usageError(
        `商品 ${group.goods_id} 的 price_yuan 改价项之间夹杂了其他写操作（索引 ${interleaved}），存在执行顺序歧义`,
        '请将同一商品的改价项连续放置，或拆分为单独操作',
      );
    }
  }
}

function registerBatchPriceItem(item, index, { priceGroups, operations }) {
  const goodsId = validateGoodsId(item.goods_id);
  const skuId = validateSkuId(item.sku_id, { allowNumber: true });
  const marketFen = item.market_price_yuan !== undefined && item.market_price_yuan !== null
    ? validatePositiveYuanField('market_price_yuan', item.market_price_yuan)
    : null;

  let group = priceGroups.get(goodsId);
  if (!group) {
    group = {
      goods_id: goodsId,
      firstIndex: index,
      lastIndex: index,
      marketFen,
      marketRaw: marketFen !== null ? item.market_price_yuan : undefined,
      seenSkus: new Set(),
      skus: [],
      indices: [],
      normalized: null,
    };
    priceGroups.set(goodsId, group);
    operations.push({ kind: 'price_group', goods_id: goodsId, group });
  } else {
    if (group.marketFen !== marketFen) {
      throw usageError(
        `商品 ${goodsId} 的 price_yuan 改价项 market_price_yuan 冲突`,
        '同一商品的多 SKU 改价必须使用相同的 market_price_yuan，或全部省略',
      );
    }
    group.lastIndex = index;
  }

  if (group.seenSkus.has(skuId)) {
    throw usageError(`商品 ${goodsId} 存在重复的 sku_id: ${skuId}`, '同一商品下每个 sku_id 只能提交一次');
  }
  group.seenSkus.add(skuId);
  group.indices.push(index);
  group.skus.push({
    sku_id: skuId,
    price_yuan: item.value,
    single_price_yuan: item.single_price_yuan,
  });
}

export function planBatchOperations(items) {
  const planned = new Array(items.length);
  const operations = [];
  const priceGroups = new Map();
  const nonPriceIndicesByGoods = new Map();

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.field === 'price_yuan') {
      registerBatchPriceItem(item, index, { priceGroups, operations });
      continue;
    }
    const plan = planGoodsWrite({ field: item.field, goodsId: item.goods_id, value: item.value });
    const goodsId = Number(plan.goods_id);
    if (!nonPriceIndicesByGoods.has(goodsId)) nonPriceIndicesByGoods.set(goodsId, []);
    nonPriceIndicesByGoods.get(goodsId).push(index);
    planned[index] = plan;
    operations.push({ kind: 'single', goods_id: goodsId, index, item });
  }

  assertNoInterleaving(priceGroups, nonPriceIndicesByGoods);

  for (const group of priceGroups.values()) {
    const normalized = validatePriceUpdateInput({
      goodsId: group.goods_id,
      skus: group.skus,
      marketPriceYuan: group.marketFen !== null ? group.marketRaw : undefined,
    });
    group.normalized = normalized;
    for (let skuIndex = 0; skuIndex < group.indices.length; skuIndex += 1) {
      planned[group.indices[skuIndex]] = buildPriceEcho(group.goods_id, normalized.skus[skuIndex], normalized.market_fen);
    }
  }

  return { planned, operations };
}

function markGroupResults(results, indices, goodsId, outcome) {
  for (const idx of indices) {
    results[idx] = { goods_id: String(goodsId), field: 'price_yuan', ...outcome };
  }
}

async function applyPriceGroupOp(ctx, op, results) {
  try {
    const receipt = await submitGoodsPricePlan(ctx.page, op.group.normalized, ctx);
    if (receipt?.fail_goods_num > 0) {
      markGroupResults(results, op.group.indices, op.goods_id, {
        ok: false,
        error_code: 'E_BUSINESS',
        message: extractPriceFailureMessage(receipt),
      });
      return false;
    }
    markGroupResults(results, op.group.indices, op.goods_id, { ok: true });
    return true;
  } catch (err) {
    markGroupResults(results, op.group.indices, op.goods_id, {
      ok: false,
      error_code: err?.code ?? 'E_GENERAL',
      message: sanitizeFailComment(err?.message ?? ''),
    });
    return false;
  }
}

async function applySingleOp(ctx, op, results) {
  const echo = { goods_id: String(op.goods_id), field: op.item.field };
  try {
    const receipt = await applyGoodsWrite(
      ctx.page,
      { field: op.item.field, goodsId: op.item.goods_id, value: op.item.value },
      ctx,
    );
    const result = toWriteResultView(receipt);
    results[op.index] = result.failed_count > 0
      ? { ...echo, ok: false, error_code: 'E_BUSINESS', message: failureMessage(result.failed_count) }
      : { ...echo, ok: true };
  } catch (err) {
    results[op.index] = { ...echo, ok: false, error_code: err?.code ?? 'E_GENERAL', message: err?.message ?? '' };
  }
}

async function applyBatchOperations(ctx, operations, totalItems) {
  const results = new Array(totalItems);
  let requestCount = 0;
  let hasAcceptedPriceWrite = false;

  for (const op of operations) {
    requestCount += 1;
    if (op.kind === 'price_group') {
      const accepted = await applyPriceGroupOp(ctx, op, results);
      hasAcceptedPriceWrite = hasAcceptedPriceWrite || accepted;
      continue;
    }
    await applySingleOp(ctx, op, results);
  }

  return { results, requestCount, hasAcceptedPriceWrite };
}

export async function executeGoodsBatchWrite(ctx, items, { confirm }) {
  const { planned, operations } = planBatchOperations(items);
  const mallId = mallIdOf(ctx);
  if (!confirm) {
    const mergeNote = operations.length < planned.length ? `（将合并为 ${operations.length} 次请求）` : '';
    const headline = [`预演：共 ${planned.length} 项商品修改${mergeNote}，未提交`];
    return {
      data: { headline, planned, count: planned.length, dry_run: true, mall_id: mallId },
      exitCode: ExitCodes.OK,
      requestCount: 0,
    };
  }
  const { results, requestCount, hasAcceptedPriceWrite } = await applyBatchOperations(ctx, operations, items.length);
  const succeeded = results.filter((item) => item.ok).length;
  const failed = results.length - succeeded;
  const headline = [`已提交 ${results.length} 项商品修改：成功 ${succeeded} 项，失败 ${failed} 项`];
  if (hasAcceptedPriceWrite) headline.push(PRICE_AUDIT_HINT);
  return {
    data: { headline, succeeded, failed, results, dry_run: false, mall_id: mallId },
    exitCode: batchExitCode(succeeded, failed),
    requestCount,
  };
}
