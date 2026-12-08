import { lazyCommand } from '../lazy-command.js';

export function register(program, wireAction) {
  const shops = program.command('shops').description('🏬 店铺管理');
  wireAction(
    shops.command('list').description('列出当前账号下所有店铺并标记当前店铺'),
    'shops.list',
    lazyCommand(async () => (await import('../shops/list.js')).run)
  );
}
