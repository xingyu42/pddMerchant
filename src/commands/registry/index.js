import { mergeCommandOptions, registerDomainCommands } from '../domain-registry.js';
import { register as registerRun } from './run.js';

export { mergeCommandOptions };

// 统一命令注册入口；includeRun 为 false 时仅注册域命令以排除 run 自身递归。
export function registerCommands(program, wireAction, { includeRun = true } = {}) {
  registerDomainCommands(program, wireAction);
  if (includeRun) registerRun(program, wireAction);
  return program;
}
