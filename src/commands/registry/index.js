import { register as registerCore } from './core.js';
import { register as registerConfig } from './config.js';
import { register as registerShops } from './shops.js';
import { register as registerOrders } from './orders.js';
import { register as registerGoods } from './goods.js';
import { register as registerPromo } from './promo.js';
import { register as registerDiagnose } from './diagnose.js';
import { register as registerAccount } from './account.js';
import { register as registerDaemon } from './daemon.js';

const DOMAIN_REGISTRARS = Object.freeze([
  registerCore,
  registerConfig,
  registerShops,
  registerOrders,
  registerGoods,
  registerPromo,
  registerDiagnose,
  registerAccount,
  registerDaemon,
]);

// 统一命令注册入口；includeRun 供后续接入 pdd run 时在子查询解析器中排除自身递归。
export function registerCommands(program, wireAction, { includeRun = true } = {}) {
  void includeRun;
  for (const registerDomain of DOMAIN_REGISTRARS) {
    registerDomain(program, wireAction);
  }
  return program;
}

export function mergeCommandOptions(commanderCmd) {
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
