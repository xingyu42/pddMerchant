// ⚡ 批量组合查询命令注册：pdd run
import { lazyCommand } from '../lazy-command.js';
import { integerArg, nonEmptyStringArg, preserveParseErrorCommand } from '../option-parsers.js';
import { DEFAULT_RUN_CONCURRENCY, MAX_RUN_CONCURRENCY } from '../../services/views/run.js';

export function register(program, wireAction) {
  const cmd = program
    .command('run')
    .description('⚡ 在单次商家会话内并发/串行执行多条查询计划')
    .argument('[commands...]', '点号命令简写，如 orders.list goods.list（与 --plan 互斥）')
    .option('--plan <file|->', '执行计划 JSON 文件路径，或 - 从 stdin 读取', nonEmptyStringArg('执行计划路径'))
    .option(
      '--concurrency <n>',
      `只读查询最大并发数（1–${MAX_RUN_CONCURRENCY}，默认 ${DEFAULT_RUN_CONCURRENCY}）`,
      integerArg(1, MAX_RUN_CONCURRENCY),
    );
  preserveParseErrorCommand(cmd);
  wireAction(cmd, 'run', lazyCommand(async () => (await import('../run.js')).run));
}
