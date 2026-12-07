import { open } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { ExitCodes, PddCliError } from './errors.js';

const DEFAULT_MAX_JSON_FILE_BYTES = 1024 * 1024;

function defaultMapJsonError(reason, meta) {
  return new PddCliError({
    code: 'E_USAGE',
    message: `无法读取 JSON 文件 (${reason})`,
    detail: {
      reason,
      ...(meta?.code ? { fs_code: String(meta.code) } : {}),
    },
    exitCode: ExitCodes.USAGE,
  });
}

/**
 * Validate and trim a file path requiring a non-empty string ending in `.json`.
 */
export function normalizeJsonFilePath(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    return { ok: false, reason: 'missing_path', path: null };
  }
  const trimmed = filePath.trim();
  if (/[\\/]$/.test(trimmed) || extname(trimmed).toLowerCase() !== '.json') {
    return { ok: false, reason: 'invalid_extension', path: null };
  }
  return { ok: true, reason: null, path: trimmed };
}

async function readBoundedUtf8(handle, maxBytes, fail) {
  const buffer = Buffer.alloc(maxBytes + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  if (offset > maxBytes) throw fail('file_too_large');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset));
  } catch {
    throw fail('invalid_utf8');
  }
}

/**
 * Read and parse a bounded UTF-8 `.json` regular file (stripping a leading BOM) with custom error mapping.
 */
export async function readBoundedJsonFile(filePath, {
  cwd = process.cwd(),
  maxBytes = DEFAULT_MAX_JSON_FILE_BYTES,
  mapError = defaultMapJsonError,
} = {}) {
  const mappedErrors = new WeakSet();
  const fail = (reason, meta) => {
    const err = mapError(reason, meta);
    if (err && typeof err === 'object') mappedErrors.add(err);
    return err;
  };

  const checked = normalizeJsonFilePath(filePath);
  if (!checked.ok) throw fail(checked.reason);

  const resolvedPath = resolve(cwd, checked.path);
  let handle;
  let rawText;
  try {
    handle = await open(resolvedPath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) throw fail('not_regular_file');
    if (stat.size > maxBytes) throw fail('file_too_large');
    rawText = await readBoundedUtf8(handle, maxBytes, fail);
  } catch (error) {
    if (error && typeof error === 'object' && mappedErrors.has(error)) throw error;
    if (error?.code === 'EISDIR') throw fail('not_regular_file');
    throw fail('io_error', { code: error?.code });
  } finally {
    await handle?.close().catch(() => {});
  }

  try {
    return JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    throw fail('invalid_json');
  }
}
