import { PddCliError, ExitCodes } from '../infra/errors.js';
import { readBoundedJsonFile } from '../infra/json-file.js';
import { validateCostEntry } from './goods-cost-input.js';

const COST_IMPORT_FILE_MESSAGES = Object.freeze({
  missing_path: '需要 JSON 文件',
  invalid_extension: '需要 JSON 文件',
  not_regular_file: '文件需要普通文件且最多 1 MiB',
  file_too_large: '文件最多 1 MiB',
  invalid_utf8: '需要 UTF-8 编码的 JSON 文件',
  invalid_json: 'JSON 语法错误',
});

function importInvalid(rowErrors) {
  return new PddCliError({
    code: 'E_COST_IMPORT_INVALID',
    message: '成本导入文件校验失败',
    detail: { row_errors: rowErrors },
    exitCode: ExitCodes.USAGE,
  });
}

function fileInvalid(message) {
  return importInvalid([{ row: null, field: null, message }]);
}

function mapCostImportFileError(reason) {
  if (reason === 'io_error') {
    return new PddCliError({
      code: 'E_COST_IMPORT_IO',
      message: '无法读取成本导入文件，请检查格式及访问权限',
      exitCode: ExitCodes.USAGE,
    });
  }
  return fileInvalid(COST_IMPORT_FILE_MESSAGES[reason] ?? '成本导入文件格式无效');
}

export async function parseCostImport(file) {
  const rows = await readBoundedJsonFile(file, { mapError: mapCostImportFileError });
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 5000) {
    throw fileInvalid('需要 1–5000 条成本记录的数组');
  }
  const entries = [];
  const errors = [];
  const keys = new Map();
  for (const [index, input] of rows.entries()) {
    try {
      const entry = validateCostEntry(input);
      const key = JSON.stringify([entry.goods_id, entry.spec]);
      if (keys.has(key)) {
        errors.push({ row: index + 1, field: 'goods_id', message: `与第 ${keys.get(key)} 条记录重复` });
      } else {
        keys.set(key, index + 1);
        entries.push(entry);
      }
    } catch (error) {
      if (!(error instanceof PddCliError) || error.code !== 'E_USAGE') throw error;
      errors.push({ row: index + 1, field: error.detail?.field ?? null, message: error.message });
    }
  }
  if (errors.length) throw importInvalid(errors);
  return entries;
}
