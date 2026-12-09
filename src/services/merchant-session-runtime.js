import { PDD_HOME } from '../adapter/auth-state.js';
import { hasAuthScopedCookieChange } from '../adapter/auth-cookie-diff.js';
import { buildMallContext } from '../adapter/mall-context.js';
import { requireMallId } from '../adapter/mall-id.js';
import { commitMerchantCandidate, recordMerchantCheck } from '../adapter/merchant-auth-storage.js';
import { createPageSession } from '../adapter/page-session.js';
import { budgetMs, remainingMs, throwIfAborted, timeoutError } from '../infra/abort.js';
import { assertMerchantVerified, boundMerchantMallId } from '../infra/auth-task.js';
import { PddCliError, ExitCodes } from '../infra/errors.js';
import { recover } from './auto-relogin.js';
import { decideRelogin } from './relogin-policy.js';
import { DEFAULT_RUN_CONCURRENCY, MAX_RUN_CONCURRENCY, toRunResultItem } from './views/run.js';

export const READONLY_LEASE_TIMEOUT_MS = 60_000;
export const WRITE_LEASE_TIMEOUT_MS = 15_000;

const PENDING = Symbol('pending');

function nowMs(runtime) {
  return runtime?.clock?.now ? runtime.clock.now() : Date.now();
}

function nowIso(runtime) {
  return new Date(nowMs(runtime)).toISOString();
}

function assertActiveBudget(runtime) {
  throwIfAborted(runtime?.signal);
  if (runtime?.deadlineAt && remainingMs({ deadlineAt: runtime.deadlineAt, clock: runtime.clock }) === 0) {
    throw timeoutError();
  }
}

export function buildAuthoritativeMallCtx(identity, tx, runtime) {
  const mallId = identity?.mallId ?? tx?.state?.merchant_auth?.mall_id ?? runtime?.accountCtx?.account?.identity ?? null;
  const displayName = identity?.displayName ?? runtime?.accountCtx?.account?.display_name ?? '';
  return buildMallContext({
    activeId: mallId,
    activeName: displayName,
    malls: [],
    source: 'verified_shop_endpoint',
  });
}

function assertBoundIdentityMatches(tx, expectedMallId, runtime) {
  const boundMallId = boundMerchantMallId(tx?.state);
  if (boundMallId && expectedMallId != null && String(expectedMallId) !== boundMallId) {
    assertMerchantVerified({
      verdict: 'failed',
      reason: 'identity_mismatch',
      http_status: null,
      checked_at: nowIso(runtime),
      authoritative: false,
    });
  }
}

async function tagOutcome(source, promise) {
  try {
    return { source, ok: true, value: await promise };
  } catch (error) {
    return { source, ok: false, error };
  }
}

async function tryAsync(fn, fallback = undefined) {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

async function closeSessionQuietly(browserSession) {
  await tryAsync(() => browserSession?.close?.());
}

function decideReloginWithoutDecrypt(runtime, tx, authResult) {
  return decideRelogin(tx.accountId, {
    now: nowMs(runtime),
    minIntervalMs: runtime?.runtimeConfig?.passwordReloginMinIntervalMs,
    authResult,
    decrypt: false,
  });
}

function createLinkedAbortController(parentSignal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    controller,
    cleanup: () => parentSignal?.removeEventListener('abort', onAbort),
  };
}

function openBrowserForLive(runtime, tx, options) {
  return runtime.ports.browser.openSession({
    headed: Boolean(options.headed ?? runtime.opts?.headed),
    storageState: tx.state,
  });
}

function buildAdoptedLiveResources({ browserSession, context, page, identity, createSnapshotContext, closeReplacement }) {
  return {
    browserSession,
    context,
    page,
    identity,
    createSnapshotContext: createSnapshotContext ?? ((_browser, snapshot) => browserSession.createSnapshotContext(snapshot)),
    closeReplacement: closeReplacement ?? null,
  };
}

async function recoverWithOptionalSession({ runtime, tx, authResult, browserSession, allowRelogin }) {
  if (!allowRelogin) assertMerchantVerified(authResult);
  const decision = decideReloginWithoutDecrypt(runtime, tx, authResult);
  if (decision.action === 'fail') throw decision.error;

  const replacement = await recover({
    tx,
    runtime,
    authResult,
    session: browserSession,
    retainContext: true,
  });
  if (browserSession) {
    await browserSession.context?.close?.();
    return buildAdoptedLiveResources({
      browserSession,
      context: replacement.context,
      page: replacement.page,
      identity: replacement.identity,
      createSnapshotContext: replacement.createSnapshotContext,
    });
  }
  return buildAdoptedLiveResources({
    browserSession: replacement.session ?? null,
    context: replacement.context,
    page: replacement.page,
    identity: replacement.identity,
    createSnapshotContext: replacement.createSnapshotContext,
    closeReplacement: replacement.close ?? null,
  });
}

async function resolveImmediatePreflight({ runtime, tx, authResult, options }) {
  if (authResult.verdict === 'verified') {
    const browserSession = await openBrowserForLive(runtime, tx, options);
    return buildAdoptedLiveResources({
      browserSession,
      context: browserSession.context,
      page: browserSession.page,
      identity: authResult.identity,
    });
  }
  recordMerchantCheck(authResult, tx);
  if (authResult.verdict === 'rejected') {
    return recoverWithOptionalSession({
      runtime,
      tx,
      authResult,
      browserSession: null,
      allowRelogin: options.allowRelogin !== false,
    });
  }
  assertMerchantVerified(authResult);
}

async function finalizePreflightWithLaunchedBrowser({ runtime, tx, authResult, browserTask, options }) {
  if (authResult.verdict === 'verified') {
    const settled = await browserTask;
    if (!settled.ok) throw settled.error;
    return buildAdoptedLiveResources({
      browserSession: settled.value,
      context: settled.value.context,
      page: settled.value.page,
      identity: authResult.identity,
    });
  }
  recordMerchantCheck(authResult, tx);
  if (authResult.verdict !== 'rejected') assertMerchantVerified(authResult);
  if (options.allowRelogin === false) assertMerchantVerified(authResult);

  const decision = decideReloginWithoutDecrypt(runtime, tx, authResult);
  if (decision.action === 'fail') throw decision.error;

  const settled = await browserTask;
  if (!settled.ok) throw settled.error;
  return recoverWithOptionalSession({
    runtime,
    tx,
    authResult,
    browserSession: settled.value,
    allowRelogin: true,
  });
}

async function coordinateConcurrentOpen({ runtime, tx, preflightPromise, preflightController, options }) {
  const preflightTask = tagOutcome('preflight', preflightPromise);
  const browserTask = tagOutcome('browser', openBrowserForLive(runtime, tx, options));
  let adoptedSession = null;
  let preflightSettled = false;

  try {
    const first = await Promise.race([browserTask, preflightTask]);
    if (first.source === 'browser') {
      if (!first.ok) {
        preflightController.abort();
        throw first.error;
      }
      const preflight = await preflightTask;
      preflightSettled = true;
      if (!preflight.ok) throw preflight.error;
      const resources = await finalizePreflightWithLaunchedBrowser({
        runtime, tx, authResult: preflight.value, browserTask, options,
      });
      adoptedSession = resources.browserSession;
      return resources;
    }

    preflightSettled = true;
    if (!first.ok) throw first.error;
    const resources = await finalizePreflightWithLaunchedBrowser({
      runtime, tx, authResult: first.value, browserTask, options,
    });
    adoptedSession = resources.browserSession;
    return resources;
  } finally {
    if (!preflightSettled) preflightController.abort();
    const settledBrowser = await browserTask;
    if (settledBrowser.ok && settledBrowser.value !== adoptedSession) {
      await closeSessionQuietly(settledBrowser.value);
    }
    await preflightTask;
  }
}

export async function openLiveSessionResources(runtime, tx, options = {}) {
  assertActiveBudget(runtime);
  const expectedMallId = runtime.accountCtx?.account?.identity;
  assertBoundIdentityMatches(tx, expectedMallId, runtime);

  const { controller: preflightController, cleanup } = createLinkedAbortController(runtime.signal);
  try {
    const preflightPromise = runtime.ports.auth.checkMerchant(tx.state, {
      scope: 'shop_read',
      expectedMallId,
      signal: preflightController.signal,
      deadlineAt: runtime.deadlineAt ?? undefined,
    });
    const immediate = await Promise.race([preflightPromise, Promise.resolve(PENDING)]);
    if (immediate !== PENDING) {
      return await resolveImmediatePreflight({ runtime, tx, authResult: immediate, options });
    }
    return await coordinateConcurrentOpen({ runtime, tx, preflightPromise, preflightController, options });
  } finally {
    cleanup();
  }
}

export async function openFixtureSessionResources(runtime, tx, options = {}) {
  assertActiveBudget(runtime);
  const expectedMallId = runtime.accountCtx?.account?.identity;
  assertBoundIdentityMatches(tx, expectedMallId, runtime);

  const authResult = await runtime.ports.auth.checkMerchant(tx.state, {
    signal: runtime.signal,
    deadlineAt: runtime.deadlineAt ?? undefined,
  });
  if (authResult.verdict === 'rejected') {
    if (options.allowRelogin === false) assertMerchantVerified(authResult);
    await recover({
      tx,
      runtime,
      authResult,
      retainContext: false,
    });
  } else {
    assertMerchantVerified(authResult);
  }

  let defaultMallCtx = null;
  try {
    if (runtime.ports?.mall) {
      defaultMallCtx = await runtime.ports.mall.detectCurrentMall(null);
    }
  } catch {
    defaultMallCtx = null;
  }

  return {
    browserSession: null,
    context: null,
    page: null,
    identity: defaultMallCtx?.activeId
      ? { mallId: defaultMallCtx.activeId, displayName: defaultMallCtx.activeName ?? '' }
      : null,
    defaultMallCtx,
    createSnapshotContext: null,
    closeReplacement: null,
  };
}

function recordUnusedMallFlag(runtime, mallFlag, warnings) {
  if (!mallFlag || warnings.includes('unused_flag_mall')) return;
  runtime.log?.warn?.({ mall: mallFlag }, 'command does not use --mall flag');
  warnings.push('unused_flag_mall');
}

function mergeDetectedMallCtx(detected, fallbackCtx) {
  if (detected?.activeId) return detected;
  if (!fallbackCtx) return detected ?? null;
  const malls = Array.isArray(detected?.malls) && detected.malls.length > 0
    ? detected.malls
    : (fallbackCtx.malls ?? []);
  return buildMallContext({
    activeId: fallbackCtx.activeId,
    activeName: detected?.activeName || fallbackCtx.activeName || '',
    malls,
    source: fallbackCtx.source ?? detected?.source ?? null,
  });
}

function applySwitchedMallState(state, targetId, switchResult, fallbackSource) {
  const targetMallId = String(targetId);
  if (state.activeMallId !== targetMallId) {
    state.readCache?.clear?.();
  }
  const fallbackCtx = targetMallId === state.verifiedMallId && state.defaultMallCtx
    ? state.defaultMallCtx
    : buildMallContext({
        activeId: targetMallId,
        activeName: switchResult?.name ?? '',
        malls: [],
        source: switchResult?.source ?? fallbackSource,
      });
  state.currentMallCtx = fallbackCtx;
  state.activeMallId = targetMallId;
  if (state.verifiedMallId != null && targetMallId !== state.verifiedMallId) {
    state.crossShopSwitched = true;
  }
  return fallbackCtx;
}

async function switchLiveMall(state, page, targetId) {
  const { runtime } = state;
  await page.goto(PDD_HOME, { waitUntil: 'domcontentloaded', timeout: budgetMs(runtime, 60000) });
  const switchResult = await runtime.ports.mall.switchMall(page, targetId, {
    strict: runtime.runtimeConfig?.mallIdStrictParse,
  });
  const fallbackCtx = applySwitchedMallState(state, targetId, switchResult, 'switch');
  const detected = await runtime.ports.mall.detectCurrentMall(page);
  state.currentMallCtx = mergeDetectedMallCtx(detected, fallbackCtx);
  state.activeMallId = state.currentMallCtx?.activeId ?? String(targetId);
  if (state.verifiedMallId != null && state.activeMallId !== state.verifiedMallId) {
    state.crossShopSwitched = true;
  }
  return state.currentMallCtx;
}

async function resolveFixtureQueryMall(state, spec, subOpts) {
  const { runtime } = state;
  const mallPort = runtime.ports?.mall;
  if (!mallPort) return state.currentMallCtx;

  if (spec.name === 'shops.list') {
    if (state.verifiedMallId != null && state.activeMallId !== state.verifiedMallId) {
      await mallPort.switchMall(null, state.verifiedMallId, { strict: runtime.runtimeConfig?.mallIdStrictParse });
      applySwitchedMallState(state, state.verifiedMallId, null, 'mock');
    }
    const detected = await tryAsync(() => mallPort.detectCurrentMall(null), null);
    const merged = mergeDetectedMallCtx(detected, state.currentMallCtx ?? state.defaultMallCtx);
    state.currentMallCtx = merged;
    state.activeMallId = merged?.activeId ?? state.activeMallId;
    return merged;
  }

  if (spec.needsMall === 'switch' && subOpts?.mall) {
    const validatedId = requireMallId(subOpts.mall, { strict: runtime.runtimeConfig?.mallIdStrictParse });
    if (validatedId === state.activeMallId) return state.currentMallCtx;
    const switchResult = await mallPort.switchMall(null, validatedId, { strict: runtime.runtimeConfig?.mallIdStrictParse });
    const fallbackCtx = applySwitchedMallState(state, validatedId, switchResult, 'mock');
    const detected = await tryAsync(() => mallPort.detectCurrentMall(null), null);
    state.currentMallCtx = mergeDetectedMallCtx(detected, fallbackCtx);
    state.activeMallId = state.currentMallCtx?.activeId ?? validatedId;
    if (state.verifiedMallId != null && state.activeMallId !== state.verifiedMallId) {
      state.crossShopSwitched = true;
    }
    return state.currentMallCtx;
  }

  if (state.crossShopSwitched && state.verifiedMallId != null && state.activeMallId !== state.verifiedMallId) {
    await mallPort.switchMall(null, state.verifiedMallId, { strict: runtime.runtimeConfig?.mallIdStrictParse });
    const fallbackCtx = applySwitchedMallState(state, state.verifiedMallId, null, 'mock');
    const restored = await tryAsync(() => mallPort.detectCurrentMall(null), null);
    state.currentMallCtx = mergeDetectedMallCtx(restored, fallbackCtx);
    state.activeMallId = state.currentMallCtx?.activeId ?? state.verifiedMallId;
  }
  return state.currentMallCtx;
}

async function resolveLiveQueryMall(state, spec, subOpts, page) {
  const { runtime } = state;
  if (spec.name === 'shops.list') {
    if (state.verifiedMallId != null && state.activeMallId !== state.verifiedMallId) {
      return switchLiveMall(state, page, state.verifiedMallId);
    }
    await page.goto(PDD_HOME, { waitUntil: 'domcontentloaded', timeout: budgetMs(runtime, 60000) });
    const detected = await runtime.ports.mall.detectCurrentMall(page);
    const merged = mergeDetectedMallCtx(detected, state.currentMallCtx ?? state.defaultMallCtx);
    state.currentMallCtx = merged;
    state.activeMallId = merged?.activeId ?? state.activeMallId;
    return merged;
  }

  if (spec.needsMall === 'switch' && subOpts?.mall) {
    const validatedId = requireMallId(subOpts.mall, { strict: runtime.runtimeConfig?.mallIdStrictParse });
    if (validatedId === state.activeMallId) return state.currentMallCtx;
    return switchLiveMall(state, page, validatedId);
  }

  if (state.verifiedMallId != null && state.activeMallId !== state.verifiedMallId) {
    return switchLiveMall(state, page, state.verifiedMallId);
  }
  return state.defaultMallCtx;
}

async function resolveQueryMall(state, spec, subOpts, warnings, page) {
  if (spec.needsMall === 'none') {
    recordUnusedMallFlag(state.runtime, subOpts?.mall, warnings);
    return null;
  }
  if (spec.needsMall !== 'current' && spec.needsMall !== 'switch') return null;
  if (state.mode === 'fixture') return resolveFixtureQueryMall(state, spec, subOpts);
  return resolveLiveQueryMall(state, spec, subOpts, page);
}

function buildQueryCtx(state, subOpts, { page, pageSession, mallCtx, warnings, correlationId, client }) {
  const { runtime } = state;
  return {
    client: client ?? runtime.ports?.endpoint ?? null,
    page,
    mallCtx,
    mallId: mallCtx?.activeId ?? null,
    accountId: runtime.accountCtx?.accountId ?? null,
    account: runtime.accountCtx?.account ?? null,
    accountSlug: runtime.accountCtx?.slug ?? null,
    config: subOpts,
    runtimeConfig: runtime.runtimeConfig ?? null,
    configOptions: runtime.configOptions ?? null,
    log: runtime.log,
    correlation_id: correlationId,
    warnings,
    signal: runtime.signal,
    deadlineAt: runtime.deadlineAt,
    clock: runtime.clock ?? null,
    scrapeCooldown: runtime.scrapeCooldown ?? null,
    runtime,
    context: state.context,
    browserSession: state.browserSession,
    pageSession,
  };
}

export async function executeSessionQuery(state, spec, subOpts = {}, runOptions = {}) {
  if (state.closed) {
    throw new PddCliError({
      code: 'E_CONFIG_INVALID',
      message: 'MerchantSession 已关闭，无法继续执行查询',
      exitCode: ExitCodes.GENERAL,
    });
  }
  const isolatedPage = Boolean(runOptions.isolatedPage) && state.mode === 'live';
  const queryWarnings = runOptions.warnings ?? state.runtime.warnings;
  const correlationId = runOptions.correlationId ?? state.runtime.correlationId;
  const queryPage = isolatedPage ? await state.context.newPage() : state.page;
  const pageSession = state.mode === 'live'
    ? createPageSession(state.context, { now: state.runtime.clock?.now })
    : null;

  const isMutatingQuery = spec?.allowAllAccounts === false;
  let succeeded = false;
  try {
    if (isMutatingQuery) state.readCache?.clear?.();
    const mallCtx = await resolveQueryMall(state, spec, subOpts, queryWarnings, queryPage);
    const baseClient = runOptions.client ?? state.runtime.ports?.endpoint ?? null;
    const effectiveClient = state.readCache
      ? state.readCache.wrapClient(baseClient, {
          getMallId: () => mallCtx?.activeId ?? state.activeMallId,
          onUpstreamCall: runOptions.onUpstreamCall,
          onCacheHit: runOptions.onCacheHit,
        })
      : baseClient;
    const ctx = buildQueryCtx(state, subOpts, {
      page: queryPage,
      pageSession,
      mallCtx,
      warnings: queryWarnings,
      correlationId,
      client: effectiveClient,
    });
    const result = await spec.run(ctx);
    if (isMutatingQuery) state.readCache?.clear?.();
    succeeded = true;
    if (pageSession) await pageSession.closeAll();
    state.hasSucceededQuery = true;
    return result;
  } catch (err) {
    if (isMutatingQuery) state.readCache?.clear?.();
    if (!succeeded && pageSession) {
      await tryAsync(() => pageSession.closeAll());
    }
    throw err;
  } finally {
    if (isolatedPage && queryPage && queryPage !== state.page) {
      await tryAsync(() => queryPage.close?.());
    }
  }
}

function isBudgetExhausted(runtime, signal) {
  if (signal?.aborted) return true;
  if (runtime?.deadlineAt != null && remainingMs({ deadlineAt: runtime.deadlineAt, clock: runtime.clock }) === 0) {
    return true;
  }
  return false;
}

function resolveDesiredMallId(state, query) {
  const needsMall = query.spec?.needsMall;
  if (needsMall !== 'current' && needsMall !== 'switch') return null;
  if (needsMall === 'switch' && query.mall != null) return String(query.mall).trim();
  return state.verifiedMallId ?? null;
}

function needsExclusiveExecution(state, query) {
  if (query.schedule?.exclusive) return true;
  const desiredMallId = resolveDesiredMallId(state, query);
  if (desiredMallId == null) return false;
  if (state.activeMallId != null && desiredMallId !== String(state.activeMallId)) return true;
  if (query.mall != null && state.verifiedMallId != null && desiredMallId !== String(state.verifiedMallId)) {
    return true;
  }
  return false;
}

function hasExplicitXhrCount(result) {
  return result != null && typeof result === 'object' && typeof result.meta?.xhr_count === 'number';
}

async function runOnePlanQuery(state, query, { isolatedPage, position }) {
  const { runtime } = state;
  const startedAt = nowMs(runtime);
  const queryWarnings = [];
  const queryIndex = query.index ?? position;
  const correlationId = `${runtime.correlationId}:q${queryIndex}`;
  let countedXhr = 0;
  let cacheHits = 0;

  try {
    const result = await executeSessionQuery(state, query.spec, query.opts, {
      isolatedPage,
      warnings: queryWarnings,
      correlationId,
      onUpstreamCall: () => {
        countedXhr += 1;
      },
      onCacheHit: () => {
        cacheHits += 1;
      },
    });
    const useExplicitXhr = cacheHits === 0 && hasExplicitXhrCount(result);
    return toRunResultItem({
      id: query.id,
      command: query.command,
      result,
      warnings: queryWarnings,
      latencyMs: Math.max(0, nowMs(runtime) - startedAt),
      ...(useExplicitXhr ? {} : { xhrCount: countedXhr }),
    });
  } catch (error) {
    return toRunResultItem({
      id: query.id,
      command: query.command,
      error,
      warnings: queryWarnings,
      latencyMs: Math.max(0, nowMs(runtime) - startedAt),
      xhrCount: countedXhr,
    });
  }
}

async function drainInFlight(inFlight) {
  while (inFlight.size > 0) {
    await Promise.all([...inFlight]);
  }
}

function launchConcurrentQuery(state, query, position, resultsByIndex, inFlight) {
  const isolatedPage = !query.schedule?.sharedPage;
  let task;
  task = (async () => {
    try {
      resultsByIndex[position] = await runOnePlanQuery(state, query, { isolatedPage, position });
    } finally {
      inFlight.delete(task);
    }
  })();
  inFlight.add(task);
}

export async function executeSessionPlan(state, plan, options = {}) {
  if (state.closed) {
    throw new PddCliError({
      code: 'E_CONFIG_INVALID',
      message: 'MerchantSession 已关闭，无法继续执行查询',
      exitCode: ExitCodes.GENERAL,
    });
  }
  const concurrency = Math.min(
    MAX_RUN_CONCURRENCY,
    Math.max(1, Number.isInteger(plan?.concurrency) ? plan.concurrency : DEFAULT_RUN_CONCURRENCY),
  );
  const queries = Array.isArray(plan?.queries) ? plan.queries : [];
  const effectiveSignal = options.signal ?? state.runtime.signal;
  const resultsByIndex = new Array(queries.length);
  const inFlight = new Set();
  let interrupted = false;

  for (let idx = 0; idx < queries.length; idx += 1) {
    if (isBudgetExhausted(state.runtime, effectiveSignal)) {
      interrupted = true;
      break;
    }
    const query = queries[idx];
    if (needsExclusiveExecution(state, query)) {
      await drainInFlight(inFlight);
      if (isBudgetExhausted(state.runtime, effectiveSignal)) {
        interrupted = true;
        break;
      }
      resultsByIndex[idx] = await runOnePlanQuery(state, query, { isolatedPage: false, position: idx });
      continue;
    }
    while (inFlight.size >= concurrency) {
      await Promise.race(inFlight);
    }
    if (isBudgetExhausted(state.runtime, effectiveSignal)) {
      interrupted = true;
      break;
    }
    launchConcurrentQuery(state, query, idx, resultsByIndex, inFlight);
  }

  await drainInFlight(inFlight);
  return {
    items: resultsByIndex.filter((entry) => entry !== undefined),
    mallId: state.verifiedMallId ?? state.activeMallId ?? null,
    interrupted,
  };
}

async function persistLiveSessionIfDirty(state) {
  const { runtime } = state;
  const activeMismatch = state.activeMallId != null && state.verifiedMallId != null
    && String(state.activeMallId) !== state.verifiedMallId;
  if (state.crossShopSwitched || activeMismatch) {
    runtime.warnings.push('auth_state_identity_mismatch');
    return;
  }

  try {
    if (state.page && !state.pageClosed) {
      await state.page.close();
      state.pageClosed = true;
    }
    const currentState = await state.context.storageState();
    if (!hasAuthScopedCookieChange(state.tx.state, currentState, { now: nowMs(runtime) })) {
      return;
    }
    const verifyContext = runtime.ports?.auth?.verifyAndSeal;
    const result = await verifyContext(state.context, {
      signal: runtime.signal,
      deadlineAt: runtime.deadlineAt ?? undefined,
      clock: runtime.clock,
      expectedMallId: state.verifiedMallId,
      createSnapshotContext: state.createSnapshotContext,
      seal: runtime.seal,
    });
    if (result.verdict !== 'verified') {
      runtime.warnings.push(result.reason === 'identity_mismatch'
        ? 'auth_state_identity_mismatch'
        : 'auth_state_persist_unverified');
      return;
    }
    state.tx.deadlineAt = runtime.deadlineAt;
    commitMerchantCandidate(result.candidate, state.tx, { seal: runtime.seal });
  } catch (err) {
    runtime.log?.warn?.({ code: err?.code ?? null }, 'auth-state: persist after command failed');
    runtime.warnings.push(err?.code === 'E_AUTH_STATE_CONFLICT'
      ? 'auth_state_persist_conflict'
      : 'auth_state_persist_failed');
  }
}

export async function closeSessionResources(state, { persist } = {}) {
  state.closed = true;
  state.readCache?.clear?.();
  if (state.mode !== 'live') return;

  const shouldPersist = persist === undefined ? state.hasSucceededQuery : Boolean(persist);
  try {
    if (shouldPersist) await persistLiveSessionIfDirty(state);
  } finally {
    if (state.context && state.context !== state.browserSession?.context) {
      await tryAsync(() => state.context.close?.());
    }
    if (state.browserSession) {
      await closeSessionQuietly(state.browserSession);
    } else if (state.closeReplacement) {
      await tryAsync(() => state.closeReplacement());
    }
  }
}
