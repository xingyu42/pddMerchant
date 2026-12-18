import { register as registerCore } from './registry/core.js';
import { register as registerConfig } from './registry/config.js';
import { register as registerShops } from './registry/shops.js';
import { register as registerOrders } from './registry/orders.js';
import { register as registerGoods } from './registry/goods.js';
import { register as registerPromo } from './registry/promo.js';
import { register as registerDiagnose } from './registry/diagnose.js';
import { register as registerAccount } from './registry/account.js';
import { register as registerDaemon } from './registry/daemon.js';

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

// 注册除 run 外的全部域命令；供 registry/index.js 与 run-plan.js 共用，避免 ESM 循环依赖。
export function registerDomainCommands(program, wireAction) {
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
