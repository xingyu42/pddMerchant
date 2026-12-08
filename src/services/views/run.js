import { ExitCodes, batchExitCode, errorToEnvelope, mapErrorToExit } from '../../infra/errors.js';
import { appendUniqueWarnings, buildEnvelope } from '../../infra/output.js';
import { text } from './_shared.js';

export const RUN_VIEW_FIELDS = Object.freeze(['headline', 'results', 'summary', 'mall_id']);
export const RUN_RESULT_ITEM_FIELDS = Object.freeze([
  'id', 'command', 'ok', 'exit_code', 'data', 'error', 'warnings', 'latency_ms', 'xhr_count',
]);
export const RUN_SUMMARY_FIELDS = Object.freeze(['total', 'attempted', 'succeeded', 'failed']);

const EXIT_CODE_ERROR_MAP = Object.freeze({
  [ExitCodes.USAGE]: { code: 'E_USAGE', suffix: '参数错误' },
  [ExitCodes.AUTH]: { code: 'E_AUTH', suffix: '认证失败' },
  [ExitCodes.RATE_LIMIT]: { code: 'E_RATE_LIMIT', suffix: '触发限流' },
  [ExitCodes.NETWORK]: { code: 'E_NETWORK', suffix: '网络请求失败' },
  [ExitCodes.BUSINESS]: { code: 'E_BUSINESS', suffix: '业务执行失败' },
  [ExitCodes.PARTIAL]: { code: 'E_PARTIAL', suffix: '部分执行失败' },
});

function toNonNegativeInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

function unwrapSubResult(result) {
  if (result == null) return { data: null, meta: null, warnings: [] };
  if (typeof result !== 'object' || Array.isArray(result)) {
    return { data: result, meta: null, warnings: [] };
  }
  const hasReservedShape = 'data' in result || 'meta' in result || 'warnings' in result;
  if (!hasReservedShape) return { data: result, meta: null, warnings: [] };
  return {
    data: result.data ?? null,
    meta: result.meta ?? null,
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
  };
}

function buildNonZeroExitError(command, exitCode) {
  const mapped = EXIT_CODE_ERROR_MAP[exitCode] ?? { code: 'E_GENERAL', suffix: '执行失败' };
  return { code: mapped.code, message: `${command} ${mapped.suffix}`, hint: '' };
}

function normalizeErrorPayload(command, error, explicitExitCode) {
  if (error instanceof Error) {
    const env = errorToEnvelope(command, error);
    return { errorObj: env.error, exitCode: explicitExitCode ?? env.meta.exit_code };
  }
  const rawCode = String(error?.code ?? 'E_GENERAL');
  const code = rawCode.startsWith('E_') ? rawCode : `E_${rawCode}`;
  const exitCode = explicitExitCode ?? mapErrorToExit(error);
  const errorObj = {
    code,
    message: error?.message ?? '',
    hint: error?.hint ?? '',
    ...(error?.detail != null ? { detail: error.detail } : {}),
  };
  return { errorObj, exitCode };
}

function resolveItemStatus(command, rawItem, unwrapped) {
  const explicitExit = typeof rawItem?.exit_code === 'number'
    ? rawItem.exit_code
    : (typeof rawItem?.exitCode === 'number' ? rawItem.exitCode : undefined);

  if (rawItem?.error != null) {
    const { errorObj, exitCode } = normalizeErrorPayload(command, rawItem.error, explicitExit);
    return { ok: false, exitCode, error: errorObj };
  }

  const exitCode = typeof unwrapped.meta?.exit_code === 'number'
    ? unwrapped.meta.exit_code
    : (explicitExit ?? ExitCodes.OK);
  if (exitCode !== ExitCodes.OK) {
    return { ok: false, exitCode, error: buildNonZeroExitError(command, exitCode) };
  }
  return { ok: true, exitCode: ExitCodes.OK, error: null };
}

export function toRunResultItem(rawItem) {
  const command = String(rawItem?.command ?? '');
  const id = String(rawItem?.id ?? command);
  const unwrapped = rawItem?.result !== undefined
    ? unwrapSubResult(rawItem.result)
    : { data: rawItem?.data ?? null, meta: null, warnings: [] };

  const warnings = [];
  appendUniqueWarnings(warnings, rawItem?.warnings);
  appendUniqueWarnings(warnings, unwrapped.warnings);

  const status = resolveItemStatus(command, rawItem, unwrapped);
  return {
    id,
    command,
    ok: status.ok,
    exit_code: status.exitCode,
    data: unwrapped.data,
    error: status.error,
    warnings,
    latency_ms: toNonNegativeInt(rawItem?.latency_ms ?? rawItem?.latencyMs),
    xhr_count: toNonNegativeInt(rawItem?.xhr_count ?? rawItem?.xhrCount ?? unwrapped.meta?.xhr_count),
  };
}

function resolveRunOutcome({ total, attempted, succeeded, failed, anyPartial, results }) {
  if (total === 0 || (attempted === total && failed === 0 && !anyPartial)) {
    return { ok: true, error: null, exitCode: ExitCodes.OK };
  }
  if (succeeded > 0 || anyPartial) {
    const message = attempted < total
      ? `共 ${total} 项查询，已执行 ${attempted} 项，成功 ${succeeded} 项，失败 ${failed} 项`
      : `共 ${total} 项查询，成功 ${succeeded} 项，失败 ${failed} 项`;
    return { ok: false, error: { code: 'E_PARTIAL', message }, exitCode: ExitCodes.PARTIAL };
  }
  const message = attempted < total
    ? `全部已执行查询均失败（共 ${total} 项，已执行 ${attempted} 项）`
    : `全部 ${total} 项查询均失败`;
  const exitCode = attempted === 0 ? ExitCodes.GENERAL : batchExitCode(results);
  return { ok: false, error: { code: 'E_RUN_ALL_FAILED', message }, exitCode };
}

function runHeadline(total, attempted, succeeded, failed) {
  if (attempted < total) {
    return [`批量执行中断：共 ${total} 项，已执行 ${attempted} 项，成功 ${succeeded} 项，失败 ${failed} 项`];
  }
  return [`批量执行完成：共 ${total} 项，成功 ${succeeded} 项，失败 ${failed} 项`];
}

export function toRunView(rawItems, { total, mallId } = {}) {
  const results = (Array.isArray(rawItems) ? rawItems : []).map((item) => toRunResultItem(item));
  const attempted = results.length;
  const resolvedTotal = typeof total === 'number' && Number.isInteger(total) && total >= attempted ? total : attempted;
  const succeeded = results.filter((item) => item.ok).length;
  const failed = attempted - succeeded;
  const anyPartial = results.some((item) => item.exit_code === ExitCodes.PARTIAL);
  const xhrCount = results.reduce((sum, item) => sum + item.xhr_count, 0);
  const outcome = resolveRunOutcome({ total: resolvedTotal, attempted, succeeded, failed, anyPartial, results });

  return {
    data: {
      headline: runHeadline(resolvedTotal, attempted, succeeded, failed),
      results,
      summary: { total: resolvedTotal, attempted, succeeded, failed },
      mall_id: text(mallId),
    },
    ok: outcome.ok,
    error: outcome.error,
    exitCode: outcome.exitCode,
    xhrCount,
  };
}

export function buildRunEnvelope(rawItems, { total, mallId, meta = {}, debugOptions } = {}) {
  const view = toRunView(rawItems, { total, mallId });
  return buildEnvelope(
    {
      ok: view.ok,
      command: 'run',
      data: view.data,
      error: view.error,
      meta: {
        ...meta,
        exit_code: view.exitCode,
        xhr_count: view.xhrCount,
      },
    },
    debugOptions,
  );
}
