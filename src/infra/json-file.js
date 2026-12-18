import { open } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { throwIfAborted } from './abort.js';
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

export async function readBoundedUtf8(handle, maxBytes, fail) {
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

function createErrorMapper(mapError) {
  const mappedErrors = new WeakSet();
  const fail = (reason, meta) => {
    const err = mapError(reason, meta);
    if (err && typeof err === 'object') mappedErrors.add(err);
    return err;
  };
  return { mappedErrors, fail };
}

function parseJsonText(rawText, fail) {
  try {
    return JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    throw fail('invalid_json');
  }
}

function toChunkBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.from(String(chunk), 'utf8');
}

function nextChunkAbortable(iterator, signal) {
  if (!signal) return iterator.next();
  throwIfAborted(signal);
  return new Promise((resolveNext, rejectNext) => {
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      try {
        throwIfAborted(signal);
      } catch (err) {
        rejectNext(err);
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(iterator.next()).then(
      (result) => {
        cleanup();
        resolveNext(result);
      },
      (err) => {
        cleanup();
        rejectNext(err);
      },
    );
  });
}

export async function readBoundedJsonStream(stream, {
  maxBytes = DEFAULT_MAX_JSON_FILE_BYTES,
  mapError = defaultMapJsonError,
  signal,
} = {}) {
  throwIfAborted(signal);
  const { mappedErrors, fail } = createErrorMapper(mapError);
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    throw fail('io_error');
  }

  const iterator = stream[Symbol.asyncIterator]();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      throwIfAborted(signal);
      const { value, done } = await nextChunkAbortable(iterator, signal);
      if (done) break;
      const buf = toChunkBuffer(value);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) throw fail('file_too_large');
      chunks.push(buf);
    }
  } catch (error) {
    if (signal?.aborted) {
      stream.pause?.();
      stream.unref?.();
      Promise.resolve(iterator.return?.()).catch(() => {});
      throwIfAborted(signal);
    }
    if (error && typeof error === 'object' && mappedErrors.has(error)) throw error;
    throw fail('io_error', { code: error?.code });
  }

  let rawText;
  try {
    rawText = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw fail('invalid_utf8');
  }

  return parseJsonText(rawText, fail);
}

export async function readBoundedJsonFile(filePath, {
  cwd = process.cwd(),
  maxBytes = DEFAULT_MAX_JSON_FILE_BYTES,
  mapError = defaultMapJsonError,
} = {}) {
  const { mappedErrors, fail } = createErrorMapper(mapError);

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

  return parseJsonText(rawText, fail);
}
