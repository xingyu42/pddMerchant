import { getAccountActionWarnings } from '../../services/relogin-policy.js';
import { daemonIsRunning } from '../../services/daemon.js';

export function buildCommandCtx(runtime, { client, page, mallCtx, ...extra }) {
  return {
    client,
    page,
    mallCtx,
    mallId: mallCtx?.activeId ?? null,
    accountId: runtime.accountCtx?.accountId ?? null,
    account: runtime.accountCtx?.account ?? null,
    accountSlug: runtime.accountCtx?.slug ?? null,
    config: runtime.opts,
    runtimeConfig: runtime.runtimeConfig ?? null,
    configOptions: runtime.configOptions ?? null,
    log: runtime.log,
    correlation_id: runtime.correlationId,
    warnings: runtime.warnings,
    signal: runtime.signal,
    deadlineAt: runtime.deadlineAt,
    clock: runtime.clock ?? null,
    scrapeCooldown: runtime.scrapeCooldown ?? null,
    runtime,
    ...extra,
  };
}

export function appendActionWarnings(spec, runtime) {
  if (spec.needsAuth && runtime.accountCtx?.accountId != null) {
    const actions = getAccountActionWarnings(runtime.accountCtx.accountId, runtime.accountCtx.slug);
    runtime.warnings.push(...actions);
    if (
      actions.length
      && !runtime.warnings.some((warning) => warning?.code === 'daemon_not_running')
      && !daemonIsRunning()
    ) {
      runtime.warnings.push({ code: 'daemon_not_running' });
    }
  }
}
