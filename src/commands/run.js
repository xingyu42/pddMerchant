import { throwIfAborted, timeoutError } from '../infra/abort.js';
import { ExitCodes, PddCliError } from '../infra/errors.js';
import { toRunView } from '../services/views/run.js';
import { withCommand } from './_runner.js';
import { loadExecutionPlan } from './run-plan.js';

function extractShorthandCommands(opts) {
  if (Array.isArray(opts?.commands)) return opts.commands;
  if (!Array.isArray(opts?.args)) return [];
  return Array.isArray(opts.args[0]) ? opts.args[0] : opts.args;
}

async function parsePlanFromOpts(opts) {
  return loadExecutionPlan(
    {
      commands: extractShorthandCommands(opts),
      plan: opts?.plan,
      concurrency: opts?.concurrency,
      headed: opts?.headed,
      allAccounts: opts?.allAccounts,
    },
    {
      stdin: opts?._stdin,
      cwd: opts?._cwd,
      readStdin: opts?._readStdin,
    },
  );
}

export const run = withCommand({
  name: 'run',
  lifecycle: 'merchant',
  needsAuth: true,
  needsMall: 'current',
  allowAllAccounts: true,
  async prepareOpts(opts) {
    const plan = await parsePlanFromOpts(opts);
    return { ...opts, _plan: plan };
  },
  isReadOnly(opts) {
    return !opts?._plan?.hasWrites;
  },
  async runSession(session, runtime) {
    const plan = runtime.opts?._plan ?? await parsePlanFromOpts(runtime.opts);
    const outcome = await session.runPlan(plan, { signal: runtime.signal });
    if (outcome.items.length === 0 && outcome.interrupted) {
      throwIfAborted(runtime.signal);
      throw timeoutError();
    }
    const view = toRunView(outcome.items, {
      total: plan.queries.length,
      mallId: outcome.mallId,
    });
    const persist = outcome.items.some((item) => item.ok || item.exit_code === ExitCodes.PARTIAL);
    return {
      ok: view.ok,
      data: view.data,
      error: view.error,
      meta: {
        exit_code: view.exitCode,
        xhr_count: view.xhrCount,
      },
      persist,
    };
  },
  async run() {
    throw new PddCliError({
      code: 'E_CONFIG_INVALID',
      message: 'pdd run 必须通过 MerchantSession 路径执行',
      exitCode: ExitCodes.GENERAL,
    });
  },
});
