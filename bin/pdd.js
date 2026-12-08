#!/usr/bin/env node
if (Number(process.versions.node.split('.')[0]) < 24) {
  process.stdout.write(JSON.stringify({
    ok: false, command: 'pdd', data: null,
    error: { code: 'E_USAGE', message: 'pdd-cli 需要 Node.js 24 或更新版本', hint: '请升级到 Node.js 24 后重试', detail: null },
    meta: { v: 2, exit_code: 2, latency_ms: 0, xhr_count: 0, warnings: [] },
  }) + '\n');
  process.exit(2);
}

const [
  { Command },
  { default: { version: CLI_VERSION } },
  { emit },
  { PddCliError, ExitCodes, mapErrorToExit, errorToEnvelope },
  { createLogger },
  { prepareCommandRuntime },
  { runCloseAllHooks },
  { register: registerCore },
  { register: registerConfig },
  { register: registerShops },
  { register: registerOrders },
  { register: registerGoods },
  { register: registerPromo },
  { register: registerDiagnose },
  { register: registerAccount },
  { register: registerDaemon },
] = await Promise.all([
  import('commander'),
  import('../package.json', { with: { type: 'json' } }),
  import('../src/infra/output.js'),
  import('../src/infra/errors.js'),
  import('../src/infra/logger.js'),
  import('../src/commands/runtime-options.js'),
  import('../src/infra/runtime-cleanup.js'),
  import('../src/commands/registry/core.js'),
  import('../src/commands/registry/config.js'),
  import('../src/commands/registry/shops.js'),
  import('../src/commands/registry/orders.js'),
  import('../src/commands/registry/goods.js'),
  import('../src/commands/registry/promo.js'),
  import('../src/commands/registry/diagnose.js'),
  import('../src/commands/registry/account.js'),
  import('../src/commands/registry/daemon.js'),
]);

let shuttingDown = false;
let daemonForeground = false;
const shutdownController = new AbortController();
function onSignal(signal) {
  if (daemonForeground) return;
  if (shuttingDown) return;
  shuttingDown = true;
  shutdownController.abort();
  const code = { SIGINT: 130, SIGTERM: 143 }[signal] ?? 128;
  process.exitCode = code;
  runCloseAllHooks({ timeoutMs: 5000 }).catch(() => {});
}
process.on('SIGINT', () => onSignal('SIGINT'));
process.on('SIGTERM', () => onSignal('SIGTERM'));

let fatalEmitted = false;
process.on('unhandledRejection', (reason) => {
  if (fatalEmitted) return;
  fatalEmitted = true;
  const envelope = errorToEnvelope('pdd', reason instanceof Error ? reason : new Error(String(reason)));
  emit(envelope, { json: true, noColor: true });
  runCloseAllHooks().catch(() => {});
  process.exitCode = ExitCodes.GENERAL;
});

process.on('uncaughtException', (err) => {
  if (!fatalEmitted) {
    fatalEmitted = true;
    const envelope = errorToEnvelope('pdd', err);
    emit(envelope, { json: true, noColor: true });
  }
  runCloseAllHooks({ timeoutMs: 3000 }).catch(() => {}).finally(() => {
    process.exit(ExitCodes.GENERAL);
  });
});

const program = new Command();
program
  .name('pdd')
  .description('拼多多商家后台 CLI · Patchright Chromium 模式\n\n命令分组：\n  📦 orders    订单管理\n  🛍️ goods     商品管理\n  🚀 promo     推广报表\n  🩺 diagnose  店铺诊断\n  🏬 shops     店铺切换\n  ⚙️ login / doctor  鉴权与环境')
  .version(CLI_VERSION)
  .option('--json', 'stdout 输出单行 JSON（便于 AI/脚本消费）')
  .option('--no-color', '禁用彩色输出')
  .option('--timeout <ms>', '全局超时（毫秒）', (value) => Number(value))
  .option('--mall <id>', '指定店铺 ID（未指定则使用当前）')
  .option('--headed', '以有头浏览器运行（调试）')
  .option('--verbose', '启用 debug 日志')
  .option('--account <slug>', '指定账号（多账号模式）')
  .option('--consumer-account <ref>', '指定消费者账号（昵称、手机号或 slug）')
  .option('--all-accounts', '对所有注册账号执行命令')
  .showHelpAfterError(false);

function isCommanderHelpOrVersion(err) {
  return err.code === 'commander.helpDisplayed'
    || err.code === 'commander.help'
    || err.code === 'commander.version';
}

function resolveEnvelopeExitCode(envelope) {
  if (envelope && envelope.ok === false) {
    return envelope.meta?.exit_code
      ?? (envelope.error?.code ? mapErrorToExit({ code: envelope.error.code }) : ExitCodes.GENERAL);
  }
  const metaExit = envelope?.meta?.exit_code;
  return (typeof metaExit === 'number' && metaExit !== 0) ? metaExit : ExitCodes.OK;
}

program.exitOverride((err) => {
  if (isCommanderHelpOrVersion(err)) {
    process.exitCode = ExitCodes.OK;
  }
  throw err;
});

function mergeOptions(commanderCmd) {
  const merged = commanderCmd.optsWithGlobals();
  const {
    json = false,
    color = true,
    timeout,
    mall,
    headed = false,
    verbose = false,
    qr = false,
    account,
    allAccounts = false,
    consumer = false,
    ...rest
  } = merged;
  return {
    ...rest,
    json: Boolean(json),
    noColor: color === false,
    timeout: typeof timeout === 'number' && Number.isFinite(timeout) ? timeout : undefined,
    timeoutMs: typeof timeout === 'number' && Number.isFinite(timeout) ? timeout : undefined,
    mall,
    headed: Boolean(headed),
    verbose: Boolean(verbose),
    qr: Boolean(qr),
    account: account || undefined,
    allAccounts: Boolean(allAccounts),
    consumer: Boolean(consumer),
  };
}

function wireAction(cmd, commandName, runFn, { runtimeConfigPolicy } = {}) {
  cmd.action(async function action(...actionArgs) {
    const commanderCmd = actionArgs.at(-1) ?? this;
    const opts = mergeOptions(commanderCmd);
    const positionalArgs = actionArgs.slice(0, -2);
    daemonForeground = commandName === 'daemon.run';
    if (positionalArgs.length > 0) opts.args = positionalArgs;
    const resolvedPolicy = runFn?.runtimeConfigPolicy ?? runtimeConfigPolicy ?? 'required';
    let runtime = null;
    try {
      runtime = await prepareCommandRuntime(opts, { runtimeConfigPolicy: resolvedPolicy });
      const runtimeConfig = runtime.runtimeConfig;
      if (runtimeConfig) createLogger({ level: runtimeConfig.logLevel, config: runtimeConfig });
      else createLogger({ level: 'silent' });
      opts.signal = shutdownController.signal;
      const envelope = await runFn(opts, { runtime, runtimeConfig });
      if (!shuttingDown) {
        process.exitCode = resolveEnvelopeExitCode(envelope);
      }
    } catch (err) {
      if (!runtime?.outputSink?.hasEmitted()) {
        const envelope = errorToEnvelope(commandName, err);
        const emitFn = runtime?.outputSink?.emit ?? emit;
        emitFn(envelope, { json: opts.json, noColor: opts.noColor });
        if (!shuttingDown) process.exitCode = envelope.meta.exit_code;
      } else if (!shuttingDown) {
        process.exitCode = mapErrorToExit(err);
      }
    } finally {
      await runtime?.closeAll();
    }
  });
}

registerCore(program, wireAction);
registerConfig(program, wireAction);
registerShops(program, wireAction);
registerOrders(program, wireAction);
registerGoods(program, wireAction);
registerPromo(program, wireAction);
registerDiagnose(program, wireAction);
registerAccount(program, wireAction);
registerDaemon(program, wireAction);
async function main() {
  try {
    await program.parseAsync(process.argv);
  } catch (err) {
    if (err && err.code && String(err.code).startsWith('commander.')) {
      if (isCommanderHelpOrVersion(err)) {
        return;
      }
      const envelope = errorToEnvelope(err.commandName ?? 'pdd', new PddCliError({
        code: 'E_USAGE',
        message: err?.message ?? 'unknown command or argument',
        hint: '',
        detail: {
          argv: process.argv.slice(2),
          commander_code: err.code,
        },
        exitCode: ExitCodes.USAGE,
      }));
      emit(envelope, { json: true, noColor: true });
      process.exitCode = ExitCodes.USAGE;
      return;
    }
    const envelope = errorToEnvelope('pdd', err);
    emit(envelope, { json: false });
    process.exitCode = envelope.meta.exit_code;
  }
}

main();
