import { open } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { ExitCodes, PddCliError } from '../../infra/errors.js';
import { normalizeSourceForCache, SOURCE_CACHE_VERSION } from './source-normalizer.js';

const MAX_SOURCE_FILE_BYTES = 1024 * 1024;
const DIGITS_ONLY_RE = /^\d+$/;

function asPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function sourceFileInvalid(reason, message, { issues } = {}) {
  return new PddCliError({
    code: 'E_SOURCE_FILE_INVALID',
    message,
    hint: '请提供合法的 UTF-8 .json 货源文件（支持直接货源对象或 v4 导出信封，不超过 1 MiB）',
    detail: {
      stage: 'prepare_source',
      source_cached: false,
      reason,
      ...(Array.isArray(issues) && issues.length > 0 ? { issues: [...issues] } : {}),
    },
    exitCode: ExitCodes.USAGE,
  });
}

function sourceFileIo(fsCode) {
  return new PddCliError({
    code: 'E_SOURCE_FILE_IO',
    message: '无法读取结构化货源文件，请检查文件路径与访问权限',
    hint: '确认文件存在且当前进程具备读取权限',
    detail: {
      stage: 'prepare_source',
      source_cached: false,
      reason: 'io_error',
      ...(fsCode ? { fs_code: String(fsCode) } : {}),
    },
    exitCode: ExitCodes.USAGE,
  });
}

function parseDigitsId(rawId) {
  if (typeof rawId === 'number') {
    if (!Number.isSafeInteger(rawId) || rawId < 0) return null;
    return String(rawId);
  }
  if (typeof rawId === 'string' && DIGITS_ONLY_RE.test(rawId)) return rawId;
  return null;
}

async function readBoundedUtf8(handle) {
  const buffer = Buffer.alloc(MAX_SOURCE_FILE_BYTES + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  if (offset > MAX_SOURCE_FILE_BYTES) {
    throw sourceFileInvalid('file_too_large', '结构化货源文件大小不能超过 1 MiB');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset));
  } catch {
    throw sourceFileInvalid('invalid_utf8', '结构化货源文件必须为严格 UTF-8 编码');
  }
}

async function readJsonText(filePath, cwd) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw sourceFileInvalid('missing_path', '结构化货源文件路径不能为空');
  }
  const trimmed = filePath.trim();
  if (extname(trimmed).toLowerCase() !== '.json') {
    throw sourceFileInvalid('invalid_extension', '结构化货源文件必须使用 .json 扩展名');
  }

  const resolvedPath = resolve(cwd, trimmed);
  let handle;
  try {
    handle = await open(resolvedPath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw sourceFileInvalid('not_regular_file', '结构化货源路径必须指向常规文件');
    }
    if (stat.size > MAX_SOURCE_FILE_BYTES) {
      throw sourceFileInvalid('file_too_large', '结构化货源文件大小不能超过 1 MiB');
    }
    return await readBoundedUtf8(handle);
  } catch (error) {
    if (error instanceof PddCliError) throw error;
    if (error?.code === 'EISDIR') {
      throw sourceFileInvalid('not_regular_file', '结构化货源路径必须指向常规文件');
    }
    throw sourceFileIo(error?.code);
  } finally {
    await handle?.close().catch(() => {});
  }
}

function unwrapStructuredPayload(parsed) {
  const root = asPlainObject(parsed);
  if (!root) {
    throw sourceFileInvalid('invalid_root_type', '结构化货源 JSON 顶层必须为对象');
  }

  if (Object.hasOwn(root, 'version')) {
    if (root.version !== SOURCE_CACHE_VERSION) {
      throw sourceFileInvalid('unsupported_version', `仅支持 version: ${SOURCE_CACHE_VERSION} 的货源信封`);
    }
    const envelopeGoodsId = parseDigitsId(root.goods_id);
    if (!envelopeGoodsId) {
      throw sourceFileInvalid('invalid_goods_id', 'v4 货源信封的 goods_id 必须为纯数字');
    }
    const sourceObj = asPlainObject(root.source);
    if (!sourceObj) {
      throw sourceFileInvalid('invalid_envelope_source', 'v4 货源信封缺少有效的 source 对象');
    }
    return { goodsId: envelopeGoodsId, source: sourceObj };
  }

  const directGoodsId = parseDigitsId(root.goodsID);
  if (!directGoodsId) {
    throw sourceFileInvalid('invalid_goods_id', '直接结构化货源对象的 goodsID 必须为纯数字');
  }
  return { goodsId: directGoodsId, source: root };
}

/** Read and validate a bounded UTF-8 structured source JSON file (direct object or v4 envelope). */
export async function readStructuredSourceFile(filePath, { cwd = process.cwd() } = {}) {
  const rawText = await readJsonText(filePath, cwd);
  let parsed;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    throw sourceFileInvalid('invalid_json', '结构化货源文件包含无效的 JSON 语法');
  }

  const { goodsId, source } = unwrapStructuredPayload(parsed);
  try {
    return normalizeSourceForCache(goodsId, source);
  } catch (error) {
    throw sourceFileInvalid(
      error?.reasonCode ?? 'schema_validation_failed',
      '结构化货源数据未通过 v4 写安全校验',
      { issues: error?.issues },
    );
  }
}
