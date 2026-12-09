import { assertMerchantVerified } from '../adapter/merchant-auth.js';
import { verifyStoredMerchant, recordMerchantCheck, withMerchantAuthUpdate } from '../adapter/merchant-auth-storage.js';
import { assertAuthTask } from '../infra/auth-task.js';
import { probeCheckLogin, selectCheckCookiesFromState } from '../adapter/merchant-auth-probe.js';
import { recover } from './auto-relogin.js';
import { createSessionReadCache } from './session-read-cache.js';
import {
  READONLY_LEASE_TIMEOUT_MS,
  WRITE_LEASE_TIMEOUT_MS,
  buildAuthoritativeMallCtx,
  closeSessionResources,
  executeSessionPlan,
  executeSessionQuery,
  openFixtureSessionResources,
  openLiveSessionResources,
} from './merchant-session-runtime.js';

function resolveLeaseTimeoutMs(options) {
  if (Number.isFinite(options.leaseTimeoutMs) && options.leaseTimeoutMs >= 0) {
    return options.leaseTimeoutMs;
  }
  return options.readOnly === false ? WRITE_LEASE_TIMEOUT_MS : READONLY_LEASE_TIMEOUT_MS;
}

function buildSessionState(runtime, tx, mode, resources) {
  const defaultMallCtx = mode === 'fixture'
    ? resources.defaultMallCtx
    : buildAuthoritativeMallCtx(resources.identity, tx, runtime);
  const verifiedMallId = defaultMallCtx?.activeId ?? null;
  return {
    mode,
    runtime,
    tx,
    browserSession: resources.browserSession,
    context: resources.context,
    page: resources.page,
    createSnapshotContext: resources.createSnapshotContext,
    closeReplacement: resources.closeReplacement,
    defaultMallCtx,
    currentMallCtx: defaultMallCtx,
    verifiedMallId,
    activeMallId: verifiedMallId,
    crossShopSwitched: false,
    hasSucceededQuery: false,
    pageClosed: false,
    closed: false,
    readCache: createSessionReadCache(),
  };
}

function createSessionHandle(state, requestClose) {
  let closePromise = null;
  return Object.freeze({
    get mode() { return state.mode; },
    get verifiedMallId() { return state.verifiedMallId; },
    get activeMallId() { return state.activeMallId; },
    get defaultMallCtx() { return state.defaultMallCtx; },
    get crossShopSwitched() { return state.crossShopSwitched; },
    get closed() { return state.closed; },
    run: (spec, subOpts, runOptions) => executeSessionQuery(state, spec, subOpts, runOptions),
    runPlan: (plan, runOptions) => executeSessionPlan(state, plan, runOptions),
    close: (closeOpts = {}) => {
      if (!closePromise) closePromise = requestClose(closeOpts);
      return closePromise;
    },
  });
}

async function openMerchantSession(runtime, options = {}) {
  const mode = runtime?.mode === 'fixture' ? 'fixture' : 'live';
  const accountId = runtime?.accountCtx?.accountId;
  const leaseTimeoutMs = resolveLeaseTimeoutMs(options);

  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  let resolveClose;
  const closeRequested = new Promise((resolve) => {
    resolveClose = resolve;
  });

  const lifecyclePromise = withMerchantAuthUpdate(accountId, async (tx) => {
    const resources = mode === 'fixture'
      ? await openFixtureSessionResources(runtime, tx, options)
      : await openLiveSessionResources(runtime, tx, options);
    const state = buildSessionState(runtime, tx, mode, resources);
    const handle = createSessionHandle(state, async (closeOpts) => {
      resolveClose(closeOpts);
      await lifecyclePromise;
    });

    resolveReady(handle);
    const closeOpts = await closeRequested;
    await closeSessionResources(state, closeOpts);
  }, {
    timeoutMs: leaseTimeoutMs,
    signal: runtime.signal,
    deadlineAt: runtime.deadlineAt,
    seal: runtime.seal,
    clock: runtime.clock,
  });

  (async () => {
    try { await lifecyclePromise; }
    catch (error) { rejectReady(error); }
  })();

  return ready;
}

/** Deep module owning one account lease, preflight auth, browser context, mall context, and dirty-check persistence. */
export const MerchantSession = Object.freeze({
  open: openMerchantSession,
  READONLY_LEASE_TIMEOUT_MS,
  WRITE_LEASE_TIMEOUT_MS,
});

// 核验已保存材料并记录非 verified 结果；login 把明确失效交回人工授权，command/patrol 进入重登。
// 只读核验（doctor、成功后的复核）直接调用 adapter，不经过本模块。
export async function checkMerchantSession(context, {
  tx,
  task = {},
  mode = 'command',
  runtime = task,
  browser,
  session,
  recoverFn = recover,
} = {}) {
  const verifyContext = task.verifyContext ?? runtime?.ports?.auth?.verifyAndSeal;
  const effectiveTask = verifyContext && !task.verifyContext ? { ...task, verifyContext } : task;
  const result = await verifyStoredMerchant(context, tx.state, effectiveTask);
  if (mode === 'patrol') assertAuthTask(task);
  if (result.verdict !== 'verified') recordMerchantCheck(result, tx);
  if (result.verdict === 'rejected') {
    if (mode === 'login') return { result };
    const replacement = await recoverFn({
      tx,
      runtime,
      authResult: result,
      session,
      browser,
      retainContext: mode !== 'patrol',
    });
    return {
      result,
      replacement,
      mallId: replacement?.identity?.mallId ?? tx.state?.merchant_auth?.mall_id,
      ...(replacement?.identity ? { identity: replacement.identity } : {}),
    };
  }
  assertMerchantVerified(result);
  return { result, mallId: result.identity.mallId };
}

// 巡检第一阶段只探测存活；返回 false 后才允许调用方创建浏览器。
export async function probeMerchantSession(tx, task) {
  assertAuthTask(task);
  if (tx.state?.merchant_auth?.last_check?.verdict === 'rejected') return false;
  let result;
  try {
    const checkMerchant = task?.authPort?.checkMerchant ?? task?.ports?.auth?.checkMerchant;
    if (typeof checkMerchant === 'function') {
      result = await checkMerchant(tx.state, { signal: task.signal, deadlineAt: task.deadlineAt });
    } else {
      const cookies = selectCheckCookiesFromState(tx.state);
      result = await probeCheckLogin(cookies, { signal: task.signal, deadlineAt: task.deadlineAt });
    }
  } catch (error) {
    if (error?.code === 'E_AUTH_CANDIDATE_INVALID') return false;
    throw error;
  }
  assertAuthTask(task);
  if (result.verdict === 'verified') return true;
  recordMerchantCheck(result, tx);
  if (result.verdict === 'rejected') return false;
  assertMerchantVerified(result);
}
