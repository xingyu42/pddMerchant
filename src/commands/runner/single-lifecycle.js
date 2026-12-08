import { createPageSession } from '../../adapter/page-session.js';
import { PddCliError, ExitCodes } from '../../infra/errors.js';
import { resolveAccountContext } from '../../infra/account-resolver.js';
import { throwIfAborted } from '../../infra/abort.js';
import { composeCommandRuntime } from '../../runtime/command-runtime.js';
import { MerchantSession } from '../../services/merchant-session.js';
import { buildCommandCtx, appendActionWarnings } from './command-ctx.js';
import { finalizeSuccess, finalizeError } from './envelope-finalizer.js';
import {
  createExecutionState,
  normalizeNeedsAccount,
  resolveCommandName,
} from './envelope-kernel.js';

export { armDeadline } from '../../infra/abort.js';

async function resolveAccount(opts, needsAuth, warnings, needsAccount = 'none') {
  const resolved = await resolveAccountContext({
    account: opts.account,
    accountId: opts.accountId,
    needsAuth,
    warnings,
  });
  if (needsAccount === 'required' && resolved.accountId == null) {
    throw new PddCliError({
      code: 'E_ACCOUNT_REQUIRED',
      message: '需要已登记的商家账号',
      hint: '使用 --account 选择账号，或执行 pdd login 登记账号',
      exitCode: ExitCodes.USAGE,
    });
  }
  return resolved;
}

async function resolveUnauthenticatedMall(mallPort, needsMall, page, opts, runtimeConfig) {
  if (needsMall !== 'current' && needsMall !== 'switch') return null;
  if (needsMall === 'switch' && opts.mall) {
    await mallPort.switchMall(page, opts.mall, { strict: runtimeConfig?.mallIdStrictParse });
  }
  return mallPort.detectCurrentMall(page);
}

async function executeUnauthenticatedLive(spec, runtime) {
  const { opts, ports } = runtime;
  return ports.browser.withSession({ headed: opts.headed }, async (session) => {
    const { context, page } = session;
    const mallCtx = await resolveUnauthenticatedMall(ports.mall, spec.needsMall, page, opts, runtime.runtimeConfig);
    runtime.selectedMallId = mallCtx?.activeId ?? null;
    const pageSession = createPageSession(context, { now: runtime.clock?.now });
    const ctx = buildCommandCtx(runtime, {
      client: ports.endpoint,
      page,
      mallCtx,
      context,
      browserSession: session,
      pageSession,
    });
    const result = await spec.run(ctx);
    await pageSession.closeAll();
    appendActionWarnings(spec, runtime);
    return finalizeSuccess(spec, runtime, result);
  });
}

async function executeAuthenticatedSession(spec, runtime) {
  const readOnly = typeof spec.isReadOnly === 'function'
    ? spec.isReadOnly(runtime.opts)
    : spec.allowAllAccounts !== false;
  const session = await MerchantSession.open(runtime, {
    readOnly,
    headed: Boolean(runtime.opts?.headed),
  });
  let closed = false;
  try {
    const result = await spec.runSession(session, runtime);
    runtime.verifiedMallId = session.verifiedMallId;
    runtime.selectedMallId = session.activeMallId;
    const persist = result?.persist !== undefined ? Boolean(result.persist) : true;
    await session.close({ persist });
    closed = true;
    appendActionWarnings(spec, runtime);
    return finalizeSuccess(spec, runtime, result);
  } finally {
    if (!closed) {
      try { await session.close({ persist: false }); } catch { /* Preserve primary command error. */ }
    }
  }
}

async function executeSessionCommand(spec, runtime) {
  try {
    return await executeAuthenticatedSession(spec, runtime);
  } catch (err) {
    appendActionWarnings(spec, runtime);
    return finalizeError(spec, runtime, err);
  }
}

async function executeAuthenticatedLive(spec, runtime) {
  const session = await MerchantSession.open(runtime, {
    readOnly: spec.allowAllAccounts !== false,
    headed: Boolean(runtime.opts?.headed),
  });
  let succeeded = false;
  try {
    const result = await session.run(spec, runtime.opts);
    succeeded = true;
    runtime.verifiedMallId = session.verifiedMallId;
    runtime.selectedMallId = session.activeMallId;
    await session.close({ persist: true });
    appendActionWarnings(spec, runtime);
    return finalizeSuccess(spec, runtime, result);
  } finally {
    if (!succeeded) {
      try { await session.close({ persist: false }); } catch { /* Preserve primary command error. */ }
    }
  }
}

async function executeLive(spec, runtime) {
  try {
    return spec.needsAuth
      ? await executeAuthenticatedLive(spec, runtime)
      : await executeUnauthenticatedLive(spec, runtime);
  } catch (err) {
    appendActionWarnings(spec, runtime);
    return finalizeError(spec, runtime, err);
  }
}

async function executeWithoutBrowser(spec, runtime) {
  try {
    throwIfAborted(runtime.signal);
    const ctx = buildCommandCtx(runtime, { client: null, page: null, mallCtx: null });
    return finalizeSuccess(spec, runtime, await spec.run(ctx));
  } catch (error) {
    return finalizeError(spec, runtime, error);
  }
}

function normalizeSingleSpec(spec, opts) {
  const commandName = resolveCommandName(spec, opts);
  const needsAuth = spec.needsAuth ?? true;
  const needsMall = spec.needsMall ?? 'current';
  const needsAccount = normalizeNeedsAccount(spec.needsAccount)
    ?? (needsAuth ? 'required' : (spec.needsBrowser === false ? 'none' : 'optional'));
  return {
    ...spec,
    name: commandName,
    command: spec.command ?? commandName,
    needsAuth,
    needsMall,
    needsAccount,
  };
}

function buildOwnedRuntimeState({ normSpec, opts, composedRuntime, parentSignal }) {
  return createExecutionState({
    spec: normSpec,
    commandName: normSpec.name,
    opts,
    composedRuntime,
    parentSignal,
  });
}

function chainDeadline(accountDeadline, parentDeadline) {
  if (!parentDeadline) return accountDeadline;
  return {
    get signal() { return accountDeadline.signal; },
    get deadlineAt() { return accountDeadline.deadlineAt; },
    pause() {
      parentDeadline.pause();
      try {
        accountDeadline.pause();
      } catch (err) {
        parentDeadline.resume();
        throw err;
      }
    },
    resume() {
      accountDeadline.resume();
      parentDeadline.resume();
    },
    dispose() {
      accountDeadline.dispose();
    },
  };
}

function prepareSingleState({ normSpec, opts, composedRuntime, parentSignal, parentDeadline, runtimeConfig, endpointState, emitResult }) {
  const ownsDeadline = !composedRuntime.deadline;
  const owned = ownsDeadline
    ? buildOwnedRuntimeState({ normSpec, opts, composedRuntime, parentSignal })
    : {
        startedAt: composedRuntime.startedAt,
        correlationId: composedRuntime.correlationId,
        warnings: composedRuntime.warnings,
        log: composedRuntime.log,
        opts: composedRuntime.opts ?? opts,
        deadline: composedRuntime.deadline,
      };
  const deadline = ownsDeadline && parentDeadline
    ? chainDeadline(owned.deadline, parentDeadline)
    : owned.deadline;
  const runtime = {
    ...composedRuntime,
    ...owned,
    deadline,
    emitResult,
    accountCtx: null,
    signal: deadline.signal,
    get deadlineAt() { return deadline.deadlineAt; },
    runtimeConfig: runtimeConfig ?? composedRuntime.runtimeConfig,
    endpointState: endpointState ?? composedRuntime.endpointState,
  };
  return { ownsDeadline, runtime };
}

export async function executeSingle(spec, opts = {}, {
  emitResult = true,
  parentSignal,
  parentDeadline = null,
  runtimeConfig,
  endpointState = null,
  runtime: providedRuntime = null,
} = {}) {
  const selfComposed = !providedRuntime;
  const composedRuntime = providedRuntime ?? await composeCommandRuntime({
    env: process.env,
    runtimeConfigPolicy: spec.runtimeConfigPolicy ?? 'maintenance',
    overrides: {
      ...(runtimeConfig !== undefined ? { runtimeConfig } : {}),
      ...(endpointState ? { endpointState } : {}),
    },
  });
  const normSpec = normalizeSingleSpec(spec, opts);
  const { ownsDeadline, runtime } = prepareSingleState({
    normSpec, opts, composedRuntime, parentSignal, parentDeadline, runtimeConfig, endpointState, emitResult,
  });

  try {
    const skipAccount = normSpec.lifecycle === 'maintenance'
      || (normSpec.needsBrowser === false && !normSpec.needsAuth && normSpec.needsAccount === 'none');
    try {
      runtime.accountCtx = skipAccount
        ? null
        : await resolveAccount(runtime.opts, normSpec.needsAuth, runtime.warnings, normSpec.needsAccount);
    } catch (err) {
      if (emitResult) return finalizeError(normSpec, runtime, err);
      throw err;
    }

    if (normSpec.needsMall === 'none' && runtime.opts.mall) {
      runtime.log.warn({ mall: runtime.opts.mall }, 'command does not use --mall flag');
      runtime.warnings.push('unused_flag_mall');
    }

    if (normSpec.needsBrowser === false && !normSpec.needsAuth) return await executeWithoutBrowser(normSpec, runtime);
    if (typeof normSpec.runSession === 'function') return await executeSessionCommand(normSpec, runtime);
    if (runtime.mode === 'fixture') {
      const { executeFixture } = await import('./fixture-runtime.js');
      return await executeFixture(normSpec, runtime);
    }
    return await executeLive(normSpec, runtime);
  } finally {
    if (ownsDeadline) runtime.deadline?.dispose();
    if (selfComposed) await composedRuntime.closeAll();
  }
}
