import { buildBatchEnvelope, batchRenderer } from '../../infra/output.js';
import { PddCliError, ExitCodes, errorToEnvelope, batchExitCode } from '../../infra/errors.js';
import { throwIfAborted } from '../../infra/abort.js';
import { listAccounts } from '../../infra/account-store.js';
import { emitEnvelope, rawDebugOptions } from './envelope-finalizer.js';
import { executeSingle } from './single-lifecycle.js';
import { normalizeCommandSpec, runWithEnvelopeKernel } from './envelope-kernel.js';

const BATCH_JITTER_MIN = 2000;
const BATCH_JITTER_MAX = 5000;

const COOLDOWN_INHERITED_PREFIX = 'cooldown_inherited_from:';
const COOLDOWN_GLOBAL_KEY = '*';

function collectRateLimitErrors(result) {
  const errors = [];
  if (result?.ok === false && result.error?.code === 'E_RATE_LIMIT') {
    errors.push(result.error);
  }
  if (Array.isArray(result?.data?.results)) {
    for (const item of result.data.results) {
      if (item?.ok === false && item.error?.code === 'E_RATE_LIMIT') {
        errors.push(item.error);
      }
    }
  }
  return errors;
}

function appendResultWarning(result, warning) {
  if (Array.isArray(result.meta?.warnings)) {
    if (!result.meta.warnings.includes(warning)) result.meta.warnings.push(warning);
    return;
  }
  result.meta = { ...result.meta, warnings: [warning] };
}

function applyCooldownAttribution(result, slug, sourcesByEndpoint) {
  const rateErrors = collectRateLimitErrors(result);
  if (rateErrors.length === 0) return sourcesByEndpoint;

  let nextSources = sourcesByEndpoint;
  for (const error of rateErrors) {
    const endpoint = error.detail?.endpoint ?? COOLDOWN_GLOBAL_KEY;
    if (error.detail?.cooldown_triggered !== true) {
      nextSources = { ...nextSources, [endpoint]: slug };
      continue;
    }
    const source = nextSources[endpoint] ?? nextSources[COOLDOWN_GLOBAL_KEY];
    if (source && source !== slug) {
      appendResultWarning(result, `${COOLDOWN_INHERITED_PREFIX}${source}`);
    }
  }
  return nextSources;
}

function listMerchantAccounts() {
  const accounts = listAccounts({ kind: 'merchant' });
  if (accounts.length === 0) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: 'No registered accounts found',
      hint: 'Run "pdd login" to register an account first',
      exitCode: ExitCodes.USAGE,
    });
  }
  return accounts;
}

function validateBatchOptions(opts) {
  if (opts.account) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: '--all-accounts and --account are mutually exclusive',
      hint: 'Use one or the other, not both',
      exitCode: ExitCodes.USAGE,
    });
  }

  return opts.mall ? ['unused_flag_mall_in_batch'] : [];
}

function buildPerAccountOptions(opts, account, batch) {
  return {
    ...opts,
    account: undefined,
    accountId: account.id,
    allAccounts: false,
    mall: undefined,
    _correlationId: `${batch.correlationId}:${account.slug}`,
  };
}

function batchJitterMs(random = Math.random) {
  return BATCH_JITTER_MIN + Math.floor(random() * (BATCH_JITTER_MAX - BATCH_JITTER_MIN));
}

function appendBatchWarnings(target, warnings) {
  for (const warning of warnings) {
    if (warning?.code === 'daemon_not_running' && target.some((entry) => entry?.code === warning.code)) continue;
    target.push(warning);
  }
}

async function runOneAccount(spec, opts, account, batch, runtimeConfig) {
  const perOpts = buildPerAccountOptions(opts, account, batch);
  const perAccountCorrelation = perOpts._correlationId;
  const scopedRuntime = batch.runtime.scopeRuntime({
    signal: batch.signal,
    correlationId: perAccountCorrelation,
  });

  try {
    const envelope = await executeSingle(spec, perOpts, {
      emitResult: false,
      parentSignal: batch.signal,
      parentDeadline: batch.runtime.deadline,
      runtime: scopedRuntime,
      ...(runtimeConfig !== undefined ? { runtimeConfig } : {}),
    }).catch((err) => errorToEnvelope(spec.name, err, {
      latency_ms: batch.runtime.clock.now() - batch.startedAt,
      correlation_id: perAccountCorrelation,
    }));

    return {
      ok: envelope.ok,
      data: envelope.data,
      error: envelope.error,
      exit_code: envelope.meta?.exit_code ?? ExitCodes.GENERAL,
      latency_ms: envelope.meta?.latency_ms ?? 0,
      command: envelope.command,
      meta: envelope.meta,
    };
  } finally {
    await scopedRuntime.closeAll();
  }
}

async function runAccountLoop(spec, opts, accounts, batch, runtimeConfig) {
  const accountResults = {};
  let cooldownSources = {};
  for (let i = 0; i < accounts.length; i++) {
    if (batch.signal.aborted) break;

    const slug = accounts[i].slug;
    batch.log.info({ slug, index: i, total: accounts.length }, 'batch: executing account');

    const result = await runOneAccount(spec, opts, accounts[i], batch, runtimeConfig);
    cooldownSources = applyCooldownAttribution(result, slug, cooldownSources);
    accountResults[slug] = result;

    if (result.meta?.warnings) {
      appendBatchWarnings(batch.warnings, result.meta.warnings);
    }

    if (i < accounts.length - 1 && !batch.signal.aborted) {
      try {
        await batch.runtime.clock.sleep(batchJitterMs(), batch.signal);
      } catch {
        break;
      }
    }
  }
  return accountResults;
}

function finalizeBatch(spec, opts, accountResults, batch, interruptedBySigint = false) {
  if (interruptedBySigint) {
    batch.warnings.push('batch_interrupted_sigint');
  }

  const batchEnvelope = buildBatchEnvelope(
    spec.name,
    accountResults,
    {
      latency_ms: batch.runtime.clock.now() - batch.startedAt,
      correlation_id: batch.correlationId,
      exit_code: interruptedBySigint ? 130 : batchExitCode(accountResults),
      warnings: [...new Set(batch.warnings)],
    },
    rawDebugOptions(batch.runtime),
  );

  emitEnvelope(batchEnvelope, { ...batch.runtime, opts }, (env, renderOpts) => [
    ...(env.data?.headline ?? []),
    batchRenderer(accountResults, renderOpts),
  ].join('\n'));

  if (interruptedBySigint) {
    process.exitCode = 130;
  }

  return batchEnvelope;
}

async function executeBatch(spec, opts, runtime) {
  const warnings = validateBatchOptions(opts);
  runtime.warnings.push(...warnings);
  throwIfAborted(runtime.signal);
  const accounts = listMerchantAccounts();

  const sigintController = new AbortController();
  let interruptedBySigint = false;
  const parentSignal = runtime.signal;
  const batchSignal = parentSignal
    ? AbortSignal.any([parentSignal, sigintController.signal])
    : sigintController.signal;
  const onSigint = () => {
    interruptedBySigint = true;
    sigintController.abort();
  };
  process.prependListener('SIGINT', onSigint);

  const batch = {
    startedAt: runtime.startedAt,
    correlationId: runtime.correlationId,
    warnings: runtime.warnings,
    log: runtime.log,
    signal: batchSignal,
    runtime,
  };
  let accountResults;
  try {
    accountResults = await runAccountLoop(spec, opts, accounts, batch, runtime.runtimeConfig);
  } finally {
    process.removeListener('SIGINT', onSigint);
  }

  if (!interruptedBySigint) throwIfAborted(parentSignal);
  return finalizeBatch(spec, opts, accountResults, batch, interruptedBySigint);
}

export function withCommand(rawSpec) {
  const spec = normalizeCommandSpec(rawSpec);
  async function executeCommand(opts = {}, extra = {}) {
    return runWithEnvelopeKernel(spec, opts, extra, async ({ spec: resolvedSpec, opts: resolvedOpts, runtime }) => {
      const preparedOpts = resolvedSpec.prepareOpts
        ? await resolvedSpec.prepareOpts(resolvedOpts, runtime)
        : resolvedOpts;
      if (preparedOpts !== resolvedOpts) runtime.opts = preparedOpts;
      if (preparedOpts.allAccounts && resolvedSpec.needsAuth) {
        return executeBatch(resolvedSpec, preparedOpts, runtime);
      }
      return executeSingle(resolvedSpec, preparedOpts, {
        emitResult: true,
        parentSignal: runtime.signal,
        runtimeConfig: runtime.runtimeConfig,
        runtime,
      });
    });
  }
  executeCommand.runtimeConfigPolicy = spec.runtimeConfigPolicy;
  executeCommand.lifecycle = spec.lifecycle;
  Object.defineProperty(executeCommand, 'spec', {
    value: spec,
    enumerable: true,
    writable: false,
    configurable: false,
  });
  return executeCommand;
}
