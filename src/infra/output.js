import chalk from 'chalk';
import Table from 'cli-table3';
import { redactRecursive } from './logger.js';

// 输出契约版本（单一来源）：单命令、批量、错误、用法错误四类 envelope 均引用此常量。
export const ENVELOPE_VERSION = 2;

function shouldUseColor({ tty, noColor, stdout }) {
  if (process.env.FORCE_COLOR === '1') return true;
  if (noColor) return false;
  if (process.env.NO_COLOR) return false;
  if (tty === false) return false;
  return Boolean(tty ?? (stdout ?? process.stdout).isTTY);
}

// JSON 序列化等价面：toJSON 返回标量的内建（如 Date）保引用透传；
// toJSON 返回对象时按 JSON.stringify 的实际输出面物化后继续处理（防 raw 借 toJSON 旁路）；
// 其余对象（含类实例）按自有可枚举属性处理 —— 与 JSON.stringify 的输出面严格一致。
function hasCustomJson(value) {
  return typeof value?.toJSON === 'function';
}

// toJSON 抛错时 JSON.stringify 终将同样抛错；此处返回 null 让调用方按标量面透传原值。
function materializeJson(value) {
  try {
    return value.toJSON();
  } catch {
    return null;
  }
}

// '__proto__' 走 [[Set]] 会改写原型而非建自有属性；defineProperty 保证逐键拷贝语义。
function setOwn(target, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    return;
  }
  target[key] = value;
}

// envelope.data 的保留键收口（design D-1）：递归删除键名严格 === 'raw' 的属性。
// 非变异；rawValue / raw_url 等近似键不受影响。
// seen 为路径栈语义（回溯时 delete）：真环 → '[Circular]'，DAG 共享引用正常展开。
function stripRaw(value, seen = new WeakSet()) {
  if (value == null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  if (hasCustomJson(value)) {
    const materialized = materializeJson(value);
    if (materialized == null || typeof materialized !== 'object') return value;
    seen.add(value);
    const out = stripRaw(materialized, seen);
    seen.delete(value);
    return out;
  }
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.map((v) => stripRaw(v, seen));
  } else {
    out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'raw') continue;
      setOwn(out, k, stripRaw(v, seen));
    }
  }
  seen.delete(value);
  return out;
}

const RAW_DEBUG_VALUE_MAX_BYTES = 65536;

function appendRawPath(base, key) {
  if (!base) return key;
  if (key.startsWith('[')) return `${base}${key}`;
  return `${base}.${key}`;
}

function truncateUtf8(str, maxBytes) {
  if (Buffer.byteLength(str) <= maxBytes) return str;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(str.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return str.slice(0, lo);
}

function serializeRawValue(value) {
  try {
    return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) ?? 'null';
  } catch {
    return JSON.stringify(String(value));
  }
}

// 剥离前收集 data 下全部 raw 键（与 stripRaw 同遍历面/同路径栈语义：DAG 共享子树每条路径各收集一次）。
function collectRawEntries(value, path, entries, seen) {
  if (value == null || typeof value !== 'object' || seen.has(value)) return;
  if (hasCustomJson(value)) {
    const materialized = materializeJson(value);
    if (materialized == null || typeof materialized !== 'object') return;
    seen.add(value);
    collectRawEntries(materialized, path, entries, seen);
    seen.delete(value);
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((v, i) => collectRawEntries(v, appendRawPath(path, `[${i}]`), entries, seen));
  } else {
    for (const [k, v] of Object.entries(value)) {
      const childPath = appendRawPath(path, k);
      if (k === 'raw') entries.push({ path: childPath, value: v });
      collectRawEntries(v, childPath, entries, seen);
    }
  }
  seen.delete(value);
}

function toRawDebugEntry({ path, value }) {
  const serialized = serializeRawValue(redactRecursive(value));
  if (Buffer.byteLength(serialized) <= RAW_DEBUG_VALUE_MAX_BYTES) {
    return { path, value: serialized };
  }
  return { path, value: truncateUtf8(serialized, RAW_DEBUG_VALUE_MAX_BYTES), truncated: true };
}

function formatRawDebugPayload(payload) {
  if (payload == null) return null;
  if (typeof payload === 'object' && !Array.isArray(payload) && Array.isArray(payload.entries)) {
    if (payload.entries.length === 0) return null;
    return JSON.stringify({
      type: 'raw_debug',
      command: payload.command ?? '',
      correlation_id: payload.correlation_id ?? payload.correlationId ?? '',
      raw: payload.entries.map(toRawDebugEntry),
    });
  }
  if (typeof payload === 'object' && !Array.isArray(payload) && payload.type === 'raw_debug' && Array.isArray(payload.raw)) {
    return JSON.stringify({
      type: 'raw_debug',
      command: payload.command ?? '',
      correlation_id: payload.correlation_id ?? payload.correlationId ?? '',
      raw: payload.raw.map((entry) => (
        entry && typeof entry === 'object' && Object.hasOwn(entry, 'path') && Object.hasOwn(entry, 'value')
          ? toRawDebugEntry(entry)
          : toRawDebugEntry({ path: 'raw', value: entry })
      )),
    });
  }
  const command = typeof payload === 'object' && !Array.isArray(payload) ? (payload.command ?? '') : '';
  const correlationId = typeof payload === 'object' && !Array.isArray(payload)
    ? (payload.correlation_id ?? payload.correlationId ?? '')
    : '';
  const path = typeof payload === 'object' && !Array.isArray(payload) && typeof payload.path === 'string'
    ? payload.path
    : 'raw';
  const rawValue = typeof payload === 'object' && !Array.isArray(payload) && Object.hasOwn(payload, 'raw')
    ? payload.raw
    : payload;
  return JSON.stringify({
    type: 'raw_debug',
    command,
    correlation_id: correlationId,
    raw: [toRawDebugEntry({ path, value: rawValue })],
  });
}

function writeRawDebug(command, correlationId, entries, { stderr = process.stderr, onRawDebug } = {}) {
  if (entries.length === 0) return;
  if (typeof onRawDebug === 'function') {
    onRawDebug({ command: command ?? '', correlation_id: correlationId ?? '', entries });
    return;
  }
  const line = formatRawDebugPayload({ command, correlation_id: correlationId, entries });
  if (line) (stderr ?? process.stderr).write(line + '\n');
}

function displayEnvelope(envelope) {
  return {
    ...envelope,
    data: redactRecursive(envelope.data),
    error: redactRecursive(envelope.error),
  };
}

function buildBatchMeta(batchMeta) {
  return {
    v: ENVELOPE_VERSION,
    batch: true,
    latency_ms: batchMeta.latency_ms ?? 0,
    correlation_id: batchMeta.correlation_id ?? '',
    exit_code: batchMeta.exit_code ?? 0,
    warnings: batchMeta.warnings ?? [],
  };
}

function collectBatchRawEntries(entries) {
  const rawEntries = [];
  for (const [slug, result] of entries) {
    if (result.ok || result.data != null) collectRawEntries(result.data, `accounts.${slug}`, rawEntries, new WeakSet());
    if (!result.ok || result.error != null) collectRawEntries(result.error, `accounts.${slug}.error`, rawEntries, new WeakSet());
  }
  return rawEntries;
}

function buildEnvelope(input, options = {}) {
  const { ok, command, data, error, meta } = input ?? {};
  const finalCommand = command ?? '';
  const finalMeta = {
    v: ENVELOPE_VERSION,
    latency_ms: 0,
    xhr_count: 0,
    warnings: [],
    ...(meta ?? {}),
  };
  // 契约版本不可被调用方 meta 覆盖（保留首位键序）
  finalMeta.v = ENVELOPE_VERSION;
  if (options?.debugRaw === true) {
    const entries = [];
    collectRawEntries(data, '', entries, new WeakSet());
    collectRawEntries(error, 'error', entries, new WeakSet());
    writeRawDebug(finalCommand, finalMeta.correlation_id, entries, options);
  }
  return {
    ok: Boolean(ok),
    command: finalCommand,
    data: stripRaw(data) ?? null,
    // error 子树同样过边界剥离（终审收口）：endpoint-client 会把后端 raw 体挂进 detail
    error: stripRaw(error) ?? null,
    meta: finalMeta,
  };
}

function renderTable(envelope, { useColor }) {
  const lines = [];
  const statusLabel = envelope.ok ? 'OK' : 'FAIL';
  const statusText = useColor
    ? (envelope.ok ? chalk.green(statusLabel) : chalk.red(statusLabel))
    : statusLabel;
  lines.push(`${statusText}  ${envelope.command || ''}`.trim());

  if (envelope.data != null) lines.push(...renderDataLines(envelope.data));

  const meta = envelope.meta ?? {};
  const metaParts = [];
  if (typeof meta.latency_ms === 'number') metaParts.push(`latency=${meta.latency_ms}ms`);
  if (typeof meta.xhr_count === 'number') metaParts.push(`xhr=${meta.xhr_count}`);
  if (Array.isArray(meta.warnings) && meta.warnings.length > 0) {
    metaParts.push(`warnings=${meta.warnings.length}`);
  }
  if (metaParts.length > 0) {
    const metaLine = metaParts.join(' ');
    lines.push(useColor ? chalk.dim(metaLine) : metaLine);
  }

  return lines.join('\n');
}

function formatCell(v) {
  if (v == null) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

// 行表：表头取全部行键的并集（保持首次出现顺序）
function renderRows(rows) {
  if (rows.length === 0) return '(no rows)';
  const headers = [...new Set(rows.flatMap((row) => Object.keys(row ?? {})))];
  const table = new Table({ head: headers });
  for (const row of rows) {
    table.push(headers.map((h) => formatCell(row?.[h])));
  }
  return table.toString();
}

function renderKeyValue(entries) {
  const table = new Table({ head: ['key', 'value'] });
  for (const [k, v] of entries) {
    table.push([k, formatCell(v)]);
  }
  return table.toString();
}

function isHeadline(value) {
  return Array.isArray(value) && value.length > 0 && value.every((line) => typeof line === 'string');
}

// v2 data：headline 逐行置顶 → items 行表 → 其余键的 key/value 表；
// 无 headline/items 的对象与数组 data 保持原渲染。
function renderDataLines(data) {
  if (Array.isArray(data)) return [renderRows(data)];
  if (typeof data !== 'object') return [String(data)];
  const lines = [];
  const rest = Object.entries(data).filter(([k, v]) => {
    if (k === 'headline' && isHeadline(v)) return false;
    return !(k === 'items' && Array.isArray(v));
  });
  if (isHeadline(data.headline)) lines.push(...data.headline);
  if (Array.isArray(data.items)) lines.push(renderRows(data.items));
  if (rest.length > 0 || lines.length === 0) lines.push(renderKeyValue(rest));
  return lines;
}

function renderError(envelope, { useColor }) {
  if (!envelope.error) return '';
  const { code, message, hint } = envelope.error;
  const header = `[${code || 'E_GENERAL'}] ${message || ''}`;
  const lines = [useColor ? chalk.red(header) : header];
  if (hint) {
    const hintLine = `hint: ${hint}`;
    lines.push(useColor ? chalk.yellow(hintLine) : hintLine);
  }
  return lines.join('\n');
}

export function emit(envelopeInput, options = {}) {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const envelope = buildEnvelope(envelopeInput, {
    debugRaw: options.debugRaw === true,
    stderr,
    onRawDebug: options.onRawDebug,
  });
  const json = options.json === true;
  const noColor = options.noColor === true;
  const tty = options.tty;
  const renderer = options.renderer;

  if (json) {
    const safeEnvelope = {
      ...envelope,
      ...(envelope.data ? { data: redactRecursive(envelope.data) } : {}),
      ...(envelope.error ? { error: redactRecursive(envelope.error) } : {}),
    };
    stdout.write(JSON.stringify(safeEnvelope) + '\n');
    if (envelope.error) {
      const errLine = renderError(safeEnvelope, { useColor: false });
      if (errLine) stderr.write(errLine + '\n');
    }
    return envelope;
  }

  const useColor = shouldUseColor({ tty, noColor, stdout });
  const display = displayEnvelope(envelope);

  if (typeof renderer === 'function') {
    const rendered = renderer(display, { useColor });
    if (rendered != null) stdout.write(String(rendered) + '\n');
  } else {
    const body = renderTable(display, { useColor });
    stdout.write(body + '\n');
  }

  if (envelope.error) {
    const errLine = renderError(display, { useColor });
    if (errLine) stderr.write(errLine + '\n');
  }
  return envelope;
}

// 批量 envelope 的事实性 headline（输出契约 v2）
function batchHeadline(total, succeeded, failed) {
  if (total === 0) return ['没有可执行的账号'];
  return [`${total} 个账号：成功 ${succeeded}，失败 ${failed}`];
}

function resolveBatchError(entries, succeeded, failed) {
  if (failed === 0) return null;
  const anyPartial = entries.some(([, result]) => (
    result.exit_code === 7 || result.meta?.exit_code === 7 || result.error?.code === 'E_PARTIAL'
  ));
  if (succeeded > 0 || anyPartial) {
    return { code: 'E_PARTIAL', message: `${failed}/${entries.length} accounts failed` };
  }
  return { code: 'E_BATCH_ALL_FAILED', message: 'all accounts failed' };
}

function buildBatchEnvelope(name, accountResults, batchMeta = {}, options = {}) {
  const entries = Object.entries(accountResults);
  const succeeded = entries.filter(([, result]) => result.ok).length;
  const failed = entries.length - succeeded;
  const meta = buildBatchMeta(batchMeta);

  if (options?.debugRaw === true) {
    writeRawDebug(name, meta.correlation_id, collectBatchRawEntries(entries), options);
  }

  const accounts = {};
  for (const [slug, result] of entries) {
    const includeData = result.ok || result.data != null;
    const includeError = !result.ok || result.error != null;
    accounts[slug] = {
      ok: result.ok,
      // 失败侧 error 同样过 stripRaw：本函数返回值即 envelope 边界（emit 的二次剥离只兜底 stdout）
      ...(includeData ? { data: stripRaw(result.data) } : {}),
      ...(includeError ? { error: stripRaw(result.error) } : {}),
      latency_ms: result.latency_ms ?? result.meta?.latency_ms ?? 0,
    };
  }

  return {
    ok: failed === 0,
    command: name,
    data: {
      headline: batchHeadline(entries.length, succeeded, failed),
      accounts,
      summary: {
        total_accounts: entries.length,
        attempted: entries.length,
        succeeded,
        failed,
      },
    },
    error: resolveBatchError(entries, succeeded, failed),
    meta,
  };
}

function batchRenderer(accountEnvelopes, { useColor }) {
  const safeAccountEnvelopes = redactRecursive(accountEnvelopes);
  const lines = [];
  for (const [slug, env] of Object.entries(safeAccountEnvelopes)) {
    const separator = `━━━ ${slug} ━━━`;
    lines.push(useColor ? chalk.bold(separator) : separator);

    const statusLabel = env.ok ? 'OK' : 'FAIL';
    const statusText = useColor
      ? (env.ok ? chalk.green(statusLabel) : chalk.red(statusLabel))
      : statusLabel;
    lines.push(`${statusText}  ${env.command || ''}`.trim());

    if (env.data != null) lines.push(...renderDataLines(env.data));

    if (env.error) {
      lines.push(renderError(env, { useColor }));
    }

    const latency = env.meta?.latency_ms ?? env.latency_ms;
    if (typeof latency === 'number') {
      const latLine = `latency=${latency}ms`;
      lines.push(useColor ? chalk.dim(latLine) : latLine);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function appendUniqueWarnings(target, incoming) {
  if (!Array.isArray(target) || !Array.isArray(incoming)) return;
  for (const warning of incoming) {
    if (warning && !target.includes(warning)) target.push(warning);
  }
}

export { buildEnvelope, buildBatchEnvelope, batchRenderer, formatRawDebugPayload };
