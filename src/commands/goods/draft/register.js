import { InvalidArgumentError } from 'commander';
import { lazyCommand } from '../../lazy-command.js';
import {
  integerArg,
  nonEmptyStringArg,
  positiveIdArg,
  preserveParseErrorCommand,
  validateParsedOptions,
} from '../../option-parsers.js';

export function registerDraft(goods, wireAction) {
  const draft = goods.command('draft').description('草稿箱管理（写入需 --confirm）');

  const listCmd = draft
    .command('list')
    .description('草稿箱列表')
    .option('--goods-id <id>', '按商品 ID 筛选', positiveIdArg('商品 ID'))
    .option('--page <n>', '页码', integerArg(1), 1)
    .option('--size <n>', '每页数量（1–50）', integerArg(1, 50), 20);
  preserveParseErrorCommand(listCmd);
  wireAction(listCmd, 'goods.draft.list', lazyCommand(async () => (await import('./list.js')).run));

  const getCmd = draft
    .command('get')
    .description('查看单条草稿详情与标题宽度')
    .requiredOption('--goods-id <id>', '商品 ID', positiveIdArg('商品 ID'))
    .option('--commit-id <id>', '草稿 commit ID（缺省时自动按 goods_id 唯一解析）', positiveIdArg('草稿 commit ID'));
  preserveParseErrorCommand(getCmd);
  wireAction(getCmd, 'goods.draft.get', lazyCommand(async () => (await import('./get.js')).run));

  const submitCmd = draft
    .command('submit')
    .description('提交已有草稿发布（默认预演，--confirm 执行）')
    .requiredOption('--goods-id <id>', '商品 ID', positiveIdArg('商品 ID'))
    .option('--commit-id <id>', '草稿 commit ID（缺省时自动按 goods_id 唯一解析）', positiveIdArg('草稿 commit ID'))
    .option('--confirm', '确认提交发布');
  preserveParseErrorCommand(submitCmd);
  wireAction(submitCmd, 'goods.draft.submit', lazyCommand(async () => (await import('./submit.js')).run));

  const deleteCmd = draft
    .command('delete')
    .description('删除已有草稿（默认预演，--confirm 执行）')
    .requiredOption('--goods-id <id>', '商品 ID', positiveIdArg('商品 ID'))
    .option('--commit-id <id>', '草稿 commit ID（缺省时自动按 goods_id 唯一解析）', positiveIdArg('草稿 commit ID'))
    .option('--confirm', '确认删除草稿');
  preserveParseErrorCommand(deleteCmd);
  wireAction(deleteCmd, 'goods.draft.delete', lazyCommand(async () => (await import('./delete.js')).run));

  const updateCmd = draft
    .command('update')
    .description('更新已有草稿的标题或运费模板（默认预演，--confirm 执行）')
    .requiredOption('--goods-id <id>', '商品 ID', positiveIdArg('商品 ID'))
    .option('--commit-id <id>', '草稿 commit ID（缺省时自动按 goods_id 唯一解析）', positiveIdArg('草稿 commit ID'))
    .option('--title <text>', '新商品标题（ASCII 计 1、中文/全角计 2，上限 60）', nonEmptyStringArg('标题'))
    .option('--cost-template <id>', '新运费模板 ID', positiveIdArg('运费模板 ID'))
    .option('--confirm', '确认保存更新');
  preserveParseErrorCommand(updateCmd);
  validateParsedOptions(updateCmd, ({ title, costTemplate }) => {
    if (title === undefined && costTemplate === undefined) {
      throw new InvalidArgumentError('请至少指定 --title 或 --cost-template 之一');
    }
  });
  wireAction(updateCmd, 'goods.draft.update', lazyCommand(async () => (await import('./update.js')).run));
}
