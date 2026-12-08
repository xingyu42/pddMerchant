import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Command } from 'commander';
import { ExitCodes, PddCliError } from '../infra/errors.js';
import { DEFAULT_RUN_CONCURRENCY, MAX_RUN_CONCURRENCY } from '../services/views/run.js';
import { resolveCommandHandler } from './lazy-command.js';
import { nonEmptyStringArg } from './option-parsers.js';
import { mergeCommandOptions, registerCommands } from './registry/index.js';

export { DEFAULT_RUN_CONCURRENCY, MAX_RUN_CONCURRENCY };
export const MAX_PLAN_QUERIES = 50;

export const RUN_SCHEDULE_CATEGORIES = Object.freeze({
  CONCURRENT_READ: 'concurrent_read',
  COMPOSITE_READ: 'composite_read',
  SHOPS_LIST: 'shops_list',
  WRITE: 'write',
});

const MAX_PLAN_BYTES = 1024 * 1024;
const EXCLUDED_MERCHANT_COMMANDS = new Set(['goods.publish']);
const COMPOSITE_READ_COMMANDS = new Set(['diagnose.shop', 'goods.segment']);
const SHOPS_LIST_COMMANDS = new Set(['shops.list']);
// 访问 yingxiao 跨域页面或走整页 fetch 拦截的读命令保留独立标签页；其余纯 mms page-api 读命令共享会话锚点页。
const ISOLATED_PAGE_READ_COMMANDS = new Set(['promo.roi', 'goods.profit', 'goods.traffic']);

let cachedCommandCatalog = null;

function usageError(message, detail = null, hint = '') {
  return new PddCliError({
    code: 'E_USAGE',
    message,
    hint,
    detail,
    exitCode: ExitCodes.USAGE,
  });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveCommandPathSegments(cmd) {
  const segments = [];
  for (let current = cmd; current && current.parent; current = current.parent) {
    segments.unshift(current.name());
  }
  return segments;
}

function getCommandCatalog() {
  if (cachedCommandCatalog) return cachedCommandCatalog;
  const catalog = new Map();
  const probe = new Command('pdd');
  registerCommands(probe, (cmd, commandName, runOrLoader) => {
    catalog.set(commandName, Object.freeze({
      pathSegments: Object.freeze(resolveCommandPathSegments(cmd)),
      load: runOrLoader,
    }));
  }, { includeRun: false });
  cachedCommandCatalog = catalog;
  return catalog;
}

function assertRunEligible(commandName, spec, { allAccounts = false, index }) {
  if (commandName === 'run') {
    throw usageError('pdd run 不支持嵌套调用 run', { query_index: index, command: 'run' });
  }
  if (!spec || spec.lifecycle !== 'merchant' || spec.needsAuth !== true || EXCLUDED_MERCHANT_COMMANDS.has(commandName)) {
    throw usageError(`命令 ${commandName} 不支持在 pdd run 中执行`, {
      query_index: index,
      command: commandName,
      lifecycle: spec?.lifecycle ?? null,
    });
  }
  if (allAccounts && spec.allowAllAccounts === false) {
    throw usageError(`--all-accounts 不支持在执行计划中包含写命令 ${commandName}`, {
      query_index: index,
      command: commandName,
    });
  }
}

function classifyRunCommand(commandName, spec) {
  if (spec.allowAllAccounts === false || commandName.startsWith('goods.update.')) {
    return { category: RUN_SCHEDULE_CATEGORIES.WRITE, exclusive: true, mutating: true, sharedPage: false };
  }
  if (COMPOSITE_READ_COMMANDS.has(commandName)) {
    return { category: RUN_SCHEDULE_CATEGORIES.COMPOSITE_READ, exclusive: true, mutating: false, sharedPage: false };
  }
  if (SHOPS_LIST_COMMANDS.has(commandName)) {
    return { category: RUN_SCHEDULE_CATEGORIES.SHOPS_LIST, exclusive: true, mutating: false, sharedPage: false };
  }
  return {
    category: RUN_SCHEDULE_CATEGORIES.CONCURRENT_READ,
    exclusive: false,
    mutating: false,
    sharedPage: !ISOLATED_PAGE_READ_COMMANDS.has(commandName),
  };
}

function validateConcurrency(value, source) {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1 || value > MAX_RUN_CONCURRENCY) {
    throw usageError(
      `${source} concurrency 必须为 1–${MAX_RUN_CONCURRENCY} 的整数`,
      { source, value },
    );
  }
  return value;
}

async function readBoundedFileText(filePath, cwd) {
  const resolvedPath = resolve(cwd, filePath);
  let handle;
  try {
    handle = await open(resolvedPath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) throw usageError('执行计划路径必须为普通文件', { reason: 'not_regular_file' });
    if (stat.size > MAX_PLAN_BYTES) throw usageError('执行计划文件超过 1 MiB 限制', { reason: 'file_too_large' });
    const buffer = Buffer.alloc(MAX_PLAN_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_PLAN_BYTES) throw usageError('执行计划文件超过 1 MiB 限制', { reason: 'file_too_large' });
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset));
  } catch (err) {
    if (err instanceof PddCliError) throw err;
    throw usageError('无法读取执行计划文件', { reason: 'io_error', fs_code: err?.code ? String(err.code) : undefined });
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readBoundedStreamText(stream) {
  const chunks = [];
  let totalBytes = 0;
  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_PLAN_BYTES) {
        throw usageError('执行计划 stdin 输入超过 1 MiB 限制', { reason: 'stdin_too_large' });
      }
      chunks.push(buf);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch (err) {
    if (err instanceof PddCliError) throw err;
    throw usageError('无法读取执行计划 stdin 输入', { reason: 'stdin_io_error' });
  }
}

function parsePlanJsonText(rawText) {
  const cleaned = String(rawText ?? '').replace(/^\uFEFF/, '').trim();
  if (!cleaned) {
    throw usageError('执行计划不能为空', { reason: 'empty_plan' });
  }
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw usageError('执行计划 JSON 解析失败', { reason: 'invalid_json' });
  }
  if (Array.isArray(parsed)) {
    return { planConcurrency: undefined, rawEntries: parsed };
  }
  if (isPlainObject(parsed) && Array.isArray(parsed.queries)) {
    const planConcurrency = validateConcurrency(parsed.concurrency, 'plan');
    return { planConcurrency, rawEntries: parsed.queries };
  }
  throw usageError('执行计划 JSON 必须为查询数组或包含 queries 数组的对象', { reason: 'invalid_plan_shape' });
}

async function loadRawPlanSource(input, io = {}) {
  const commands = Array.isArray(input?.commands) ? input.commands : [];
  const planPath = typeof input?.plan === 'string' ? input.plan.trim() : '';
  const hasCommands = commands.length > 0;
  const hasPlan = planPath.length > 0;

  if (hasCommands && hasPlan) {
    throw usageError('--plan 与位置命令参数互斥，请仅指定其一', { reason: 'conflicting_plan_source' });
  }
  if (!hasCommands && !hasPlan) {
    throw usageError('请提供要执行的命令或使用 --plan <file|->', { reason: 'empty_plan' });
  }

  if (hasCommands) {
    const rawEntries = commands.map((cmd, index) => {
      if (typeof cmd !== 'string' || !cmd.trim()) {
        throw usageError(`第 ${index + 1} 项命令必须为非空字符串`, { query_index: index });
      }
      return { command: cmd.trim() };
    });
    return { planConcurrency: undefined, rawEntries };
  }

  const rawText = planPath === '-'
    ? (typeof io.readStdin === 'function' ? await io.readStdin() : await readBoundedStreamText(io.stdin ?? process.stdin))
    : await readBoundedFileText(planPath, io.cwd ?? process.cwd());
  return parsePlanJsonText(rawText);
}

function normalizeEntryFields(entry, index) {
  if (!isPlainObject(entry)) {
    throw usageError(`queries[${index}] 必须为对象`, { query_index: index });
  }

  let explicitId;
  if (entry.id !== undefined) {
    if (typeof entry.id !== 'string' || !entry.id.trim()) {
      throw usageError(`queries[${index}].id 必须为非空字符串`, { query_index: index });
    }
    explicitId = entry.id.trim();
  }

  let explicitMall;
  if (entry.mall !== undefined) {
    if (typeof entry.mall !== 'string' || !entry.mall.trim()) {
      throw usageError(`queries[${index}].mall 必须为非空字符串`, { query_index: index });
    }
    explicitMall = entry.mall.trim();
  }

  const hasCommand = entry.command !== undefined;
  const hasArgv = entry.argv !== undefined;
  if (hasCommand && hasArgv) {
    throw usageError(`queries[${index}] 不能同时指定 command 与 argv`, { query_index: index });
  }
  if (!hasCommand && !hasArgv) {
    throw usageError(`queries[${index}] 必须指定 command 或 argv`, { query_index: index });
  }
  if (hasArgv && entry.args !== undefined) {
    throw usageError(`queries[${index}] 不能同时指定 argv 与 args`, { query_index: index });
  }

  return { explicitId, explicitMall };
}

async function resolveEntryArgv(entry, index, commandCatalog, allAccounts) {
  if (entry.command !== undefined) {
    if (typeof entry.command !== 'string' || !entry.command.trim()) {
      throw usageError(`queries[${index}].command 必须为非空字符串`, { query_index: index });
    }
    const name = entry.command.trim();
    if (name === 'run') {
      throw usageError('pdd run 不支持嵌套调用 run', { query_index: index, command: 'run' });
    }
    const catalogEntry = commandCatalog.get(name);
    if (!catalogEntry) {
      throw usageError(`未知命令: ${name}`, { query_index: index, command: name });
    }
    const handler = await resolveCommandHandler(catalogEntry.load);
    assertRunEligible(name, handler?.spec ?? null, { allAccounts, index });
    if (entry.args !== undefined && (!Array.isArray(entry.args) || !entry.args.every((arg) => typeof arg === 'string'))) {
      throw usageError(`queries[${index}].args 必须为字符串数组`, { query_index: index });
    }
    return [...catalogEntry.pathSegments, ...(entry.args ?? [])];
  }

  if (!Array.isArray(entry.argv) || entry.argv.length === 0 || !entry.argv.every((arg) => typeof arg === 'string')) {
    throw usageError(`queries[${index}].argv 必须为非空字符串数组`, { query_index: index });
  }
  const [first, ...rest] = entry.argv;
  const trimmedFirst = first.trim();
  if (trimmedFirst === 'run') {
    throw usageError('pdd run 不支持嵌套调用 run', { query_index: index, command: 'run' });
  }
  const catalogEntry = commandCatalog.get(trimmedFirst);
  if (catalogEntry) {
    const handler = await resolveCommandHandler(catalogEntry.load);
    assertRunEligible(trimmedFirst, handler?.spec ?? null, { allAccounts, index });
    return [...catalogEntry.pathSegments, ...rest];
  }
  return [...entry.argv];
}

async function parseSubcommandArgv(argv, index) {
  const parser = new Command('pdd');
  parser
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .exitOverride()
    .showHelpAfterError(false)
    .showSuggestionAfterError(false)
    .addHelpCommand(false)
    .option('--mall <id>', '指定店铺 ID', nonEmptyStringArg('店铺 ID'));

  let captured = null;
  registerCommands(parser, (cmd, commandName, runOrLoader) => {
    cmd.allowExcessArguments(false);
    cmd.action(async (...actionArgs) => {
      const commanderCmd = actionArgs.at(-1);
      const positionalArgs = actionArgs.slice(0, -2);
      const opts = mergeCommandOptions(commanderCmd);
      if (positionalArgs.length > 0) opts.args = positionalArgs;
      const handler = await resolveCommandHandler(runOrLoader);
      captured = { commandName, spec: handler?.spec ?? null, opts };
    });
  }, { includeRun: false });

  try {
    await parser.parseAsync(argv, { from: 'user' });
  } catch (err) {
    throw usageError(err?.message ?? '子查询参数解析失败', {
      query_index: index,
      argv,
      ...(err?.code ? { commander_code: err.code } : {}),
    });
  }

  if (!captured || !captured.spec) {
    throw usageError('子查询未匹配到可执行命令', { query_index: index, argv });
  }
  return captured;
}

function assignQueryIds(parsedQueries) {
  const totalByCommand = new Map();
  for (const query of parsedQueries) {
    totalByCommand.set(query.command, (totalByCommand.get(query.command) ?? 0) + 1);
  }

  const seenByCommand = new Map();
  const usedIds = new Set();
  for (const query of parsedQueries) {
    const occurrence = (seenByCommand.get(query.command) ?? 0) + 1;
    seenByCommand.set(query.command, occurrence);
    const resolvedId = query.explicitId
      ?? (totalByCommand.get(query.command) > 1 ? `${query.command}#${occurrence}` : query.command);

    if (usedIds.has(resolvedId)) {
      throw usageError(`执行计划中存在重复的查询 id: ${resolvedId}`, {
        query_index: query.index,
        id: resolvedId,
      });
    }
    usedIds.add(resolvedId);
    query.id = resolvedId;
    delete query.explicitId;
  }
  return parsedQueries;
}

async function parseQueryEntry(entry, index, commandCatalog, allAccounts) {
  const { explicitId, explicitMall } = normalizeEntryFields(entry, index);
  const argv = await resolveEntryArgv(entry, index, commandCatalog, allAccounts);
  const { commandName, spec, opts } = await parseSubcommandArgv(argv, index);
  assertRunEligible(commandName, spec, { allAccounts, index });

  if (explicitMall !== undefined && opts.mall !== undefined) {
    throw usageError(`queries[${index}] 不可同时指定 mall 字段与 --mall 参数`, {
      query_index: index,
      command: commandName,
    });
  }
  const mall = explicitMall ?? opts.mall;
  const finalOpts = explicitMall !== undefined ? { ...opts, mall: explicitMall } : opts;

  return {
    index,
    explicitId,
    id: '',
    command: commandName,
    spec,
    opts: finalOpts,
    mall,
    schedule: classifyRunCommand(commandName, spec),
  };
}

export async function loadExecutionPlan(input = {}, io = {}) {
  if (input.headed === true) {
    throw usageError('pdd run 不支持 --headed 调试模式', { reason: 'headed_not_supported' });
  }
  const allAccounts = Boolean(input.allAccounts);
  const cliConcurrency = validateConcurrency(input.concurrency, 'cli');
  const { planConcurrency, rawEntries } = await loadRawPlanSource(input, io);
  if (rawEntries.length === 0) {
    throw usageError('执行计划不能为空', { reason: 'empty_plan' });
  }
  if (rawEntries.length > MAX_PLAN_QUERIES) {
    throw usageError(`执行计划最多支持 ${MAX_PLAN_QUERIES} 条查询，收到 ${rawEntries.length} 条`, {
      reason: 'plan_too_large',
      max: MAX_PLAN_QUERIES,
      received: rawEntries.length,
    });
  }

  const commandCatalog = getCommandCatalog();
  const parsedQueries = [];
  for (let index = 0; index < rawEntries.length; index += 1) {
    parsedQueries.push(await parseQueryEntry(rawEntries[index], index, commandCatalog, allAccounts));
  }

  const queries = assignQueryIds(parsedQueries);
  return {
    concurrency: cliConcurrency ?? planConcurrency ?? DEFAULT_RUN_CONCURRENCY,
    hasWrites: queries.some((query) => query.schedule.mutating),
    queries,
  };
}
