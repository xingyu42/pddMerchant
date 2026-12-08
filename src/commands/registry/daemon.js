import { lazyCommand } from '../lazy-command.js';

const SUBCOMMANDS = [
  ['start', '后台启动', lazyCommand(async () => (await import('../daemon.js')).start)],
  ['stop', '停止进程', lazyCommand(async () => (await import('../daemon.js')).stop)],
  ['restart', '重启进程（更新代码后使用）', lazyCommand(async () => (await import('../daemon.js')).restart)],
  ['status', '运行状态', lazyCommand(async () => (await import('../daemon.js')).status)],
  ['run', '前台运行', lazyCommand(async () => (await import('../daemon.js')).run)],
  ['link', '生成一次性控制台访问链接', lazyCommand(async () => (await import('../daemon.js')).link)],
];

export function register(program, wireAction) {
  const group = program.command('daemon').description('常驻进程管理');
  for (const [name, description, handler] of SUBCOMMANDS) {
    wireAction(group.command(name).description(description), `daemon.${name}`, handler);
  }
}
