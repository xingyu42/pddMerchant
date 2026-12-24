import { withCommand } from '../../_runner.js';
import { PddCliError, ExitCodes } from '../../../infra/errors.js';
import { isRecord } from '../../../infra/units.js';
import { executeGoodsBatchWrite, GOODS_WRITE_FIELDS, planBatchOperations } from '../../../services/goods-write.js';

const CHANGES_FORMAT = '格式: [{"goods_id":1001,"field":"price_yuan","value":29.9,"sku_id":"456","single_price_yuan":39.9,"market_price_yuan":49.9}]（改价单位为元，market_price_yuan 可选）';

function assertField(field, index) {
  if (field === 'price') {
    throw new PddCliError({
      code: 'E_USAGE',
      message: `changes[${index}].field "price" 已移除，请改用 "price_yuan"（单位：元）`,
      hint: CHANGES_FORMAT,
      exitCode: ExitCodes.USAGE,
    });
  }
  if (!field || !GOODS_WRITE_FIELDS.includes(field)) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: `changes[${index}].field 必须为 ${GOODS_WRITE_FIELDS.join('|')}，收到: ${field}`,
      hint: CHANGES_FORMAT,
      exitCode: ExitCodes.USAGE,
    });
  }
}

function parseChangesJson(raw) {
  try {
    return JSON.parse(raw, (key, value, context) => {
      if ((key !== 'goods_id' && key !== 'sku_id') || typeof value !== 'number') return value;
      if (!Number.isInteger(value) || Number.isSafeInteger(value)) return value;
      const source = typeof context?.source === 'string' ? context.source : String(value);
      throw new PddCliError({
        code: 'E_USAGE',
        message: `${key} 裸数字字面量超出安全整数范围: ${source}`,
        hint: key === 'sku_id'
          ? '请将 sku_id 作为 JSON 字符串传入（例如 "123456789012345678"）'
          : 'goods_id 必须为 JS 安全范围内的正整数（不超过 9007199254740991）',
        exitCode: ExitCodes.USAGE,
      });
    });
  } catch (err) {
    if (err instanceof PddCliError) throw err;
    throw new PddCliError({
      code: 'E_USAGE',
      message: '--changes JSON 解析失败',
      hint: CHANGES_FORMAT,
      exitCode: ExitCodes.USAGE,
    });
  }
}

function parseChanges(raw) {
  const items = typeof raw === 'string' ? parseChangesJson(raw) : raw;
  if (!Array.isArray(items) || items.length === 0) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: '--changes 必须为非空 JSON 数组',
      hint: CHANGES_FORMAT,
      exitCode: ExitCodes.USAGE,
    });
  }
  return items.map((item, index) => {
    if (!isRecord(item)) {
      throw new PddCliError({
        code: 'E_USAGE',
        message: `changes[${index}] 必须为对象`,
        exitCode: ExitCodes.USAGE,
      });
    }
    const { goods_id, field, value, sku_id, single_price_yuan, market_price_yuan } = item;
    assertField(field, index);
    return {
      goods_id,
      field,
      value,
      ...(Object.hasOwn(item, 'sku_id') ? { sku_id } : {}),
      ...(Object.hasOwn(item, 'single_price_yuan') ? { single_price_yuan } : {}),
      ...(Object.hasOwn(item, 'market_price_yuan') ? { market_price_yuan } : {}),
    };
  });
}

export function validateBatchUpdateOptions({ changes }) {
  planBatchOperations(parseChanges(changes));
}

export const run = withCommand({
  name: 'goods.update.batch',
  needsAuth: true,
  needsMall: 'switch',
  allowAllAccounts: false,
  async run(ctx) {
    const { changes, confirm } = ctx.config;
    const items = parseChanges(changes);
    const { data, exitCode, requestCount } = await executeGoodsBatchWrite(ctx, items, { confirm });
    const xhrCount = data.dry_run ? 0 : requestCount;
    return { data, meta: { xhr_count: xhrCount, exit_code: exitCode } };
  },
});
