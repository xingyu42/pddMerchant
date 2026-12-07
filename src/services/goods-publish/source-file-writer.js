import { randomUUID } from 'node:crypto';
import { rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { ExitCodes, PddCliError } from '../../infra/errors.js';
import { serializeSourceCachePayload } from './source-normalizer.js';

function invalidOutOption(reason, message) {
  return new PddCliError({
    code: 'E_USAGE',
    message,
    hint: '请通过 --out 提供以 .json 结尾的导出文件路径',
    detail: {
      stage: 'prepare_out',
      reason,
    },
    exitCode: ExitCodes.USAGE,
  });
}

function sourceExportIoError(fsCode, reason = 'io_error') {
  return new PddCliError({
    code: 'E_SOURCE_FILE_IO',
    message: '无法写入结构化货源导出文件，请检查目标路径与写入权限',
    hint: '确认父目录已存在、目标不是目录，且当前进程具备写入权限',
    detail: {
      stage: 'export_source',
      reason,
      ...(fsCode ? { fs_code: String(fsCode) } : {}),
    },
    exitCode: ExitCodes.USAGE,
  });
}

/** Validate optional `--out <file>` against `.json` extension and resolve relative to `cwd`. */
export function validateSourceOutPath(outFile, { cwd = process.cwd() } = {}) {
  if (outFile === undefined || outFile === null) return null;
  if (typeof outFile !== 'string' || outFile.trim() === '') {
    throw invalidOutOption('missing_path', '导出文件路径不能为空');
  }
  const trimmed = outFile.trim();
  if (extname(trimmed).toLowerCase() !== '.json') {
    throw invalidOutOption('invalid_extension', '导出文件必须使用 .json 扩展名');
  }
  return resolve(cwd, trimmed);
}

function serializeExportPayload(goodsId, source, clock) {
  const nowMs = typeof clock?.now === 'function' ? clock.now() : Date.now();
  try {
    return serializeSourceCachePayload(goodsId, source, {
      cachedAt: new Date(nowMs).toISOString(),
    });
  } catch (error) {
    throw new PddCliError({
      code: 'E_SOURCE_FILE_INVALID',
      message: '源商品数据未通过 v4 导出校验',
      hint: '检查抓取结果是否包含完整规格、价格、预览图与商品属性',
      detail: {
        stage: 'export_source',
        reason: error?.reasonCode ?? 'schema_validation_failed',
        ...(Array.isArray(error?.issues) && error.issues.length > 0 ? { issues: [...error.issues] } : {}),
      },
      exitCode: ExitCodes.BUSINESS,
    });
  }
}

async function assertExportTargetNotDirectory(targetPath) {
  try {
    const existing = await stat(targetPath);
    if (existing.isDirectory()) {
      throw sourceExportIoError('EISDIR', 'target_is_directory');
    }
  } catch (error) {
    if (error instanceof PddCliError) throw error;
    if (error?.code === 'ENOENT') return;
    throw sourceExportIoError(error?.code);
  }
}

/** Atomically write a v4 structured source JSON payload via same-directory temp file + rename. */
export async function writeStructuredSourceExport(targetPath, goodsId, source, { clock } = {}) {
  const serialized = serializeExportPayload(goodsId, source, clock);
  await assertExportTargetNotDirectory(targetPath);

  const dir = dirname(targetPath);
  const tempPath = join(dir, `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
  let renamed = false;

  try {
    await writeFile(tempPath, serialized, 'utf8');
    await rename(tempPath, targetPath);
    renamed = true;
    return targetPath;
  } catch (error) {
    if (error instanceof PddCliError) throw error;
    const reason = error?.code === 'EISDIR' ? 'target_is_directory' : 'io_error';
    throw sourceExportIoError(error?.code, reason);
  } finally {
    if (!renamed) {
      await rm(tempPath, { force: true }).catch(() => {});
    }
  }
}
