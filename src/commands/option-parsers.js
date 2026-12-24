// 在 Commander 解析阶段校验选项（invalidArgument → E_USAGE），不启动浏览器。
import { InvalidArgumentError } from 'commander';
import { PddCliError } from '../infra/errors.js';
import { isCalendarDate } from '../infra/units.js';
import { acceptsReportDays } from '../services/operating-report.js';

const PRESERVED_PARSE_ERROR_CODES = new Set([
  'commander.invalidArgument',
  'commander.conflictingOption',
  'commander.missingMandatoryOptionValue',
]);

function resolveCommandPath(command) {
  const segments = [];
  for (let current = command; current && current.parent; current = current.parent) {
    segments.unshift(current.name());
  }
  return segments.length > 0 ? segments.join('.') : command.name();
}

export function preserveParseErrorCommand(command) {
  command.exitOverride((error) => {
    if (PRESERVED_PARSE_ERROR_CODES.has(error.code)) {
      error.commandName = resolveCommandPath(command);
    }
    throw error;
  });
}

function normalizeValidationError(error, command) {
  if (error instanceof PddCliError) {
    const invalid = new InvalidArgumentError(error.message);
    invalid.commandName = resolveCommandPath(command);
    if (typeof error.hint === 'string') invalid.hint = error.hint;
    return invalid;
  }
  if (error instanceof InvalidArgumentError) error.commandName = resolveCommandPath(command);
  return error;
}

export function validateParsedOptions(command, validator) {
  command.hook('preAction', (_command, actionCommand) => {
    try {
      const result = validator(actionCommand.opts(), actionCommand);
      if (result && typeof result.then === 'function') {
        return result.catch((error) => {
          throw normalizeValidationError(error, command);
        });
      }
      return result;
    } catch (error) {
      throw normalizeValidationError(error, command);
    }
  });
}

export function nonEmptyStringArg(label) {
  return (value) => {
    const text = value.trim();
    if (!text) throw new InvalidArgumentError(`${label}不能为空`);
    return text;
  };
}

export function shanghaiTimeBoundArg(bound) {
  const time = bound === 'start' ? '00:00:00' : '23:59:59';
  return (value) => {
    const text = value.trim();
    if (isCalendarDate(text)) return Date.parse(`${text}T${time}+08:00`) / 1000;
    if (/^\d+$/.test(text)) {
      const seconds = Number(text);
      if (Number.isSafeInteger(seconds)) return seconds;
    }
    throw new InvalidArgumentError('需为有效的 YYYY-MM-DD 日期或非负 Unix 秒整数');
  };
}

export function withReportDays(command, definition) {
  preserveParseErrorCommand(command);
  return command.option('--days <n>', definition.days.description,
    reportDaysArg(definition), definition.days.default);
}

// 只接受十进制整数写法；小数、科学计数和十六进制返回 null。
function parseIntegerText(value) {
  const text = String(value).trim();
  return /^-?\d+$/.test(text) ? Number(text) : null;
}

export function reportDaysArg(definition) {
  return (value) => {
    const parsed = parseIntegerText(value);
    if (parsed === null || !acceptsReportDays(definition, parsed)) {
      throw new InvalidArgumentError(definition.days.message);
    }
    return parsed;
  };
}

function isGoodsId(id) {
  return /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
}

// 单个商品 ID：返回正整数字符串。
export function goodsIdArg(value) {
  const id = String(value).trim();
  if (!isGoodsId(id)) throw new InvalidArgumentError('需为正整数商品 ID');
  return id;
}

// 正整数字符串 ID（允许超过 JS 安全整数，用于草稿 goods_id / goods_commit_id / 运费模板 ID）。
export function positiveIdArg(label) {
  return (value) => {
    const id = String(value).trim();
    if (!/^[1-9]\d*$/.test(id)) throw new InvalidArgumentError(`${label}需为正整数`);
    return id;
  };
}

// 星级列表：逗号分隔的 1–5，去重并升序，返回字符串数组（上游 descScore 的形状）。
export function starsArg(value) {
  const stars = String(value).split(',').map((star) => star.trim());
  if (stars.some((star) => !/^[1-5]$/.test(star))) throw new InvalidArgumentError('需为 1–5 的星级，可用逗号分隔');
  return [...new Set(stars)].sort();
}

// 可重复的商品 ID 选项：每次出现可用逗号分隔多个 ID，累积去重；非正整数在解析阶段拒绝。
export function goodsIdListArg(value, previous = []) {
  const ids = String(value).split(',').map((id) => id.trim());
  if (!ids.every(isGoodsId)) {
    throw new InvalidArgumentError('需为正整数商品 ID，可重复传入或用逗号分隔');
  }
  return [...new Set([...previous, ...ids])];
}

export function integerArg(min = 1, max = Number.MAX_SAFE_INTEGER) {
  const message = max === Number.MAX_SAFE_INTEGER ? `需为不小于 ${min} 的整数` : `需为 ${min}–${max} 的整数`;
  return (value) => {
    const parsed = parseIntegerText(value);
    if (parsed === null || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      throw new InvalidArgumentError(message);
    }
    return parsed;
  };
}
