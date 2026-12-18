import { PddCliError, ExitCodes, daemonStopTimeout } from '../../src/infra/errors.js';
import { buildMallContext, normalizeMallRecord } from '../../src/adapter/mall-context.js';
import { requireMallId } from '../../src/adapter/mall-id.js';
import { createCandidateSeal, deepFreeze } from '../../src/infra/candidate-seal.js';
import { assertAuthTask, boundMerchantMallId } from '../../src/infra/auth-task.js';
import { resolveClock } from '../../src/infra/clock.js';
import { createDeterministicTakeoverChannel, invalidTakeoverInput } from '../../src/adapter/takeover.js';
import {
  combineAbortSignals,
  createDriverSessionHandle,
  validateDriverDependencies,
  validateDriverOpenParams,
} from '../../src/adapter/console-login-driver-shared.js';
import {
  browserRuntimeError,
  assertValidOwnerTag,
  assertValidStorageState,
} from '../../src/adapter/browser-validation.js';

function makeMemoryPage(context) {
  return {
    __memory: true,
    context: () => context,
    url: () => 'https://mms.pinduoduo.com',
    goto: async () => {},
    close: async () => {},
  };
}

function makeMemoryContext(storageState) {
  const snapshot = structuredClone({
    cookies: storageState?.cookies ?? [],
    origins: storageState?.origins ?? [],
  });
  const context = {
    __memory: true,
    storageState: async () => structuredClone(snapshot),
    cookies: async () => structuredClone(snapshot.cookies),
    addCookies: async (cookies) => {
      if (!Array.isArray(cookies)) return;
      for (const cookie of cookies) snapshot.cookies.push(structuredClone(cookie));
    },
    newPage: async () => makeMemoryPage(context),
    close: async () => {},
  };
  return context;
}

/** Create an in-memory BrowserRuntimePort test double with instance-scoped session tracking. */
export function createInMemoryBrowserRuntime({
  available = true,
  reclaimCount = 0,
  onLaunch,
  createPage,
} = {}) {
  const activeSessions = new Set();
  const sessionRecords = new WeakMap();
  const launches = [];
  const derivedContexts = [];
  let closeAllInFlight = null;

  function activeRecord(session) {
    const record = session && typeof session === 'object' ? sessionRecords.get(session) : null;
    if (!record || record.closed) throw browserRuntimeError('browser_profile_missing');
    return record;
  }

  async function checkAvailability() {
    return {
      ok: Boolean(available),
      detail: available ? { memory: true } : { error: 'chromium 不可用' },
    };
  }

  async function openSession(options = {}) {
    const { headed = false, storageState, ownerTag } = options;
    assertValidOwnerTag(ownerTag);
    assertValidStorageState(storageState);
    if (onLaunch) await onLaunch(options);

    const context = makeMemoryContext(storageState);
    const page = createPage ? createPage(context, options) : makeMemoryPage(context);
    const profile = Object.freeze({
      mode: headed ? 'headed' : 'headless',
      channel: 'memory',
      version: '136.0.0.0',
    });
    const record = { closed: false, profile, session: null };
    const launchEntry = {
      headed,
      ownerTag,
      storageState: storageState ? structuredClone({ cookies: storageState.cookies, origins: storageState.origins }) : undefined,
      profile,
      closed: false,
    };

    const session = Object.freeze({
      page,
      context,
      async close() {
        if (record.closed) return;
        record.closed = true;
        launchEntry.closed = true;
        activeSessions.delete(session);
        await page.close?.();
        await context.close?.();
      },
      async createSnapshotContext(snapshotState) {
        activeRecord(session);
        assertValidStorageState(snapshotState, { required: true });
        return makeMemoryContext(snapshotState);
      },
    });

    record.session = session;
    sessionRecords.set(session, record);
    activeSessions.add(session);
    launches.push(launchEntry);
    return session;
  }

  async function withSession(optionsOrFn, maybeFn) {
    const hasOptions = typeof optionsOrFn !== 'function';
    const options = hasOptions ? (optionsOrFn ?? {}) : {};
    const fn = hasOptions ? maybeFn : optionsOrFn;
    const session = await openSession(options);
    try {
      return await fn(session);
    } finally {
      await session.close();
    }
  }

  async function deriveConsumerContext(session, { storageState, proxy } = {}) {
    const record = activeRecord(session);
    assertValidStorageState(storageState);
    const context = makeMemoryContext(storageState);
    const page = createPage ? createPage(context, { storageState, proxy }) : makeMemoryPage(context);
    const entry = {
      profile: record.profile,
      proxy: proxy ?? null,
      storageState: storageState ? structuredClone({ cookies: storageState.cookies, origins: storageState.origins }) : null,
      closed: false,
    };
    derivedContexts.push(entry);
    return {
      context,
      page,
      async close() {
        entry.closed = true;
        await page.close?.();
        await context.close?.();
      },
    };
  }

  async function reclaimOrphans() {
    return reclaimCount;
  }

  async function closeAll() {
    if (closeAllInFlight) return closeAllInFlight;
    closeAllInFlight = (async () => {
      const snapshot = [...activeSessions];
      await Promise.allSettled(snapshot.map((session) => session.close()));
    })();
    try {
      return await closeAllInFlight;
    } finally {
      closeAllInFlight = null;
    }
  }

  return Object.freeze({
    checkAvailability,
    withSession,
    openSession,
    deriveConsumerContext,
    reclaimOrphans,
    closeAll,
    launches,
    derivedContexts,
  });
}

/** Create an in-memory MallPort test double sharing the exact normalization and strict ID rules. */
export function createInMemoryMallPort({
  currentMall = { id: '900001', name: 'Memory Shop' },
  malls = [currentMall].filter(Boolean),
  source = 'memory',
  noSwitchUi = false,
  simulateSwitchMismatch = false,
} = {}) {
  let active = currentMall ? normalizeMallRecord(currentMall) : null;
  if (active && !active.id) active = null;
  const rawList = Array.isArray(malls) ? [...malls] : [];

  async function detectCurrentMall() {
    return buildMallContext({
      activeId: active?.id ?? null,
      activeName: active?.name ?? '',
      malls: rawList,
      source: active?.id ? source : null,
    });
  }

  async function listMalls() {
    const ctx = await detectCurrentMall();
    if (ctx.malls.length > 0) return ctx.malls;
    if (ctx.activeId) return [{ id: ctx.activeId, name: ctx.activeName, is_current: true }];
    throw new PddCliError({
      code: 'E_MALL_LIST_EMPTY',
      message: '未能获取店铺列表',
      hint: '确认已登录，或手动在浏览器中点击店铺切换下拉确认 UI',
      exitCode: ExitCodes.GENERAL,
    });
  }

  async function switchMall(_target, mallId, { strict } = {}) {
    const validatedId = requireMallId(mallId, { strict });
    if (active?.id === validatedId) {
      return { id: active.id, name: active.name, source };
    }
    if (noSwitchUi) {
      throw new PddCliError({
        code: 'E_MALL_SWITCH_NO_UI',
        message: '未找到店铺切换入口（单店铺账号或 UI 改版）',
        hint: '单店铺账号无需切换；确认当前店铺或升级 mall-switcher selector',
        exitCode: ExitCodes.GENERAL,
      });
    }
    const normalizedMalls = await listMalls().catch((error) => {
      if (error?.code === 'E_MALL_LIST_EMPTY') return [];
      throw error;
    });
    const found = normalizedMalls.find((item) => item.id === validatedId);
    if (!found) {
      throw new PddCliError({
        code: 'E_MALL_NOT_FOUND',
        message: `未找到店铺 ${validatedId}`,
        hint: '执行 pdd shops list 查看可用店铺',
        exitCode: ExitCodes.USAGE,
      });
    }
    if (simulateSwitchMismatch) {
      throw new PddCliError({
        code: 'E_MALL_SWITCH_FAILED',
        message: `店铺切换失败：期望 ${validatedId}，实际 ${active?.id ?? 'null'}`,
        hint: '重试 pdd shops list 确认目标店铺 ID',
        exitCode: ExitCodes.GENERAL,
      });
    }
    active = { id: found.id, name: found.name, is_current: true };
    return { id: found.id, name: found.name, source };
  }

  return Object.freeze({
    detectCurrentMall,
    listMalls,
    switchMall,
  });
}

/** Create an in-memory DaemonProcessPort test double with synthetic PIDs and kill guards. */
export function createInMemoryDaemonProcessPort({
  initialPids = [],
  selfPid = process.pid,
  failKillPids = new Set(),
  onSpawn,
} = {}) {
  let nextPid = 10000;
  const processes = new Map();
  for (const pid of initialPids) {
    if (Number.isSafeInteger(pid) && pid > 0) {
      processes.set(pid, { alive: true, args: ['daemon', 'run'], env: {} });
    }
  }

  function spawnDetached({ env: extraEnv } = {}) {
    let pid = ++nextPid;
    while (processes.has(pid) || pid === selfPid) pid = ++nextPid;
    const record = { alive: true, args: ['daemon', 'run'], env: { ...(extraEnv ?? {}) } };
    processes.set(pid, record);
    onSpawn?.(pid, record);
    return { pid };
  }

  function stopByPid(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === selfPid) {
      throw daemonStopTimeout({ reason: 'kill_failed' });
    }
    if (failKillPids.has(pid)) {
      throw daemonStopTimeout({ pid, reason: 'kill_failed' });
    }
    const existing = processes.get(pid);
    if (!existing || !existing.alive) {
      return { stopped: true, alreadyExited: true };
    }
    existing.alive = false;
    return { stopped: true, alreadyExited: false };
  }

  function isRunning(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    return processes.get(pid)?.alive === true;
  }

  return Object.freeze({
    spawnDetached,
    stopByPid,
    isRunning,
    processes,
  });
}

/** Create an in-memory 3-method AuthPort test double with CandidateSeal and authoritative support. */
export function createInMemoryAuthPort({
  seal = createCandidateSeal(),
  authoritative = true,
  merchantVerdict = 'verified',
  merchantIdentity = { mallId: '900001', displayName: 'Memory Shop' },
  consumerOnline = true,
  consumerUrl = 'https://mobile.yangkeduo.com/home',
  requirePassId = false,
  now = Date.now,
} = {}) {
  if (!seal || typeof seal.seal !== 'function' || typeof seal.assert !== 'function') {
    throw new PddCliError({
      code: 'E_CONFIG_INVALID',
      message: 'createInMemoryAuthPort 需要有效的 CandidateSeal 实例',
      exitCode: ExitCodes.GENERAL,
    });
  }
  const checkedAt = () => new Date(now()).toISOString();

  function hasValidPassId(state) {
    return Array.isArray(state?.cookies) && state.cookies.some((cookie) => cookie.name === 'PASS_ID' && cookie.value);
  }

  function resolveScope(scope = 'login') {
    if (scope !== 'login' && scope !== 'shop_read') {
      throw new PddCliError({
        code: 'E_CONFIG_INVALID',
        message: `不支持的商家认证检查范围：${scope}`,
        exitCode: ExitCodes.GENERAL,
      });
    }
    return scope;
  }

  async function resolveShopReadResult(state, options, boundMallId) {
    const identity = typeof merchantIdentity === 'function' ? await merchantIdentity(state, options) : merchantIdentity;
    const resolvedExpectedMallId = options.expectedMallId ?? boundMallId;
    if (resolvedExpectedMallId != null && String(resolvedExpectedMallId) !== String(identity.mallId)) {
      return { verdict: 'failed', reason: 'identity_mismatch', http_status: 200, checked_at: checkedAt(), authoritative };
    }
    const normalizedIdentity = { mallId: String(identity.mallId), displayName: String(identity.displayName ?? '') };
    return { verdict: 'verified', reason: 'shop_read', http_status: 200, checked_at: checkedAt(), identity: normalizedIdentity, authoritative };
  }

  async function checkMerchant(state, options = {}) {
    const scope = resolveScope(options.scope);
    if (options.signal?.aborted) {
      return { verdict: 'indeterminate', reason: 'cancelled', http_status: null, checked_at: checkedAt(), authoritative };
    }
    if (options.deadlineAt != null && now() >= options.deadlineAt) {
      return { verdict: 'indeterminate', reason: 'deadline', http_status: null, checked_at: checkedAt(), authoritative };
    }
    if (!options.force && state?.merchant_auth?.last_check?.verdict === 'rejected') {
      return { verdict: 'rejected', reason: 'known_rejected', http_status: null, checked_at: checkedAt(), authoritative };
    }
    const boundMallId = scope === 'shop_read' ? boundMerchantMallId(state) : null;
    if (boundMallId && options.expectedMallId != null && String(options.expectedMallId) !== boundMallId) {
      return { verdict: 'failed', reason: 'identity_mismatch', http_status: null, checked_at: checkedAt(), authoritative };
    }
    if (requirePassId && !hasValidPassId(state)) {
      if (scope === 'shop_read') {
        return { verdict: 'rejected', reason: 'auth_missing', http_status: null, checked_at: checkedAt(), authoritative };
      }
      throw new PddCliError({
        code: 'E_AUTH_CANDIDATE_INVALID',
        message: '候选登录材料无法用于协议核验',
        detail: { reason: 'pass_id_missing' },
        exitCode: ExitCodes.AUTH,
      });
    }
    const resolved = typeof merchantVerdict === 'function' ? await merchantVerdict(state, options) : merchantVerdict;
    const verdict = typeof resolved === 'string' ? resolved : resolved.verdict;
    const scopeField = resolved?.scope ? { scope: resolved.scope } : {};
    if (verdict === 'rejected') {
      return { verdict: 'rejected', reason: resolved?.reason ?? 'login_false', http_status: resolved?.http_status ?? 200, checked_at: checkedAt(), authoritative };
    }
    if (verdict === 'failed') {
      return { verdict: 'failed', reason: resolved?.reason ?? 'shop_read_rejected', http_status: resolved?.http_status ?? 200, checked_at: checkedAt(), ...scopeField, authoritative };
    }
    if (verdict !== 'verified') {
      return { verdict: 'indeterminate', reason: resolved?.reason ?? 'network_error', http_status: resolved?.http_status ?? null, checked_at: checkedAt(), ...scopeField, authoritative };
    }
    if (scope === 'login') {
      return { verdict: 'verified', reason: 'login_true', http_status: 200, checked_at: checkedAt(), authoritative };
    }
    return resolveShopReadResult(state, options, boundMallId);
  }

  async function verifyAndSeal(sessionOrContext, options = {}) {
    const activeSeal = options.seal === undefined ? seal : options.seal;
    if (!activeSeal || typeof activeSeal.seal !== 'function' || typeof activeSeal.assert !== 'function') {
      throw new PddCliError({
        code: 'E_CONFIG_INVALID',
        message: 'verifyAndSeal 需要有效的 CandidateSeal 实例',
        exitCode: ExitCodes.GENERAL,
      });
    }
    if (options.state?.merchant_auth?.last_check?.verdict === 'rejected') {
      return { verdict: 'rejected', reason: 'known_rejected', checked_at: checkedAt(), http_status: null, authoritative };
    }
    const boundMallId = boundMerchantMallId(options.state);
    if (boundMallId && options.expectedMallId != null && String(options.expectedMallId) !== boundMallId) {
      return { verdict: 'failed', reason: 'identity_mismatch', checked_at: checkedAt(), http_status: null, authoritative };
    }
    if (options.signal?.aborted) {
      return { verdict: 'indeterminate', reason: 'cancelled', checked_at: checkedAt(), http_status: null, authoritative };
    }
    if (options.deadlineAt != null && now() >= options.deadlineAt) {
      return { verdict: 'indeterminate', reason: 'deadline', checked_at: checkedAt(), http_status: null, authoritative };
    }

    const context = sessionOrContext?.context ?? sessionOrContext;
    const rawState = context?.storageState ? await context.storageState() : (options.state ?? { cookies: [], origins: [] });
    const snapshot = deepFreeze(structuredClone(rawState));

    if (requirePassId && !hasValidPassId(snapshot)) {
      return { verdict: 'rejected', reason: 'auth_missing', checked_at: checkedAt(), http_status: null, authoritative };
    }
    const resolved = typeof merchantVerdict === 'function' ? await merchantVerdict(snapshot, options) : merchantVerdict;
    const verdict = typeof resolved === 'string' ? resolved : resolved.verdict;
    if (verdict === 'rejected') {
      return { verdict: 'rejected', reason: resolved?.reason ?? 'login_false', checked_at: checkedAt(), http_status: resolved?.http_status ?? 200, authoritative };
    }
    if (verdict !== 'verified') {
      return { verdict: 'indeterminate', reason: resolved?.reason ?? 'network_error', checked_at: checkedAt(), http_status: resolved?.http_status ?? null, authoritative };
    }
    const identity = typeof merchantIdentity === 'function' ? await merchantIdentity(snapshot, options) : merchantIdentity;
    const resolvedExpectedMallId = options.expectedMallId ?? boundMallId;
    if (resolvedExpectedMallId != null && String(resolvedExpectedMallId) !== String(identity.mallId)) {
      return { verdict: 'failed', reason: 'identity_mismatch', checked_at: checkedAt(), http_status: 200, authoritative };
    }
    const time = checkedAt();
    const normalizedIdentity = { mallId: String(identity.mallId), displayName: String(identity.displayName ?? '') };
    const candidate = activeSeal.seal({ state: snapshot, identity: normalizedIdentity, checked_at: time, scope: 'shop_read' });
    return {
      verdict: 'verified',
      reason: 'shop_read',
      checked_at: time,
      http_status: 200,
      identity: normalizedIdentity,
      candidate,
      authoritative,
    };
  }

  async function checkConsumerOnline(target, options = {}) {
    const ok = typeof consumerOnline === 'function' ? await consumerOnline(target, options) : Boolean(consumerOnline);
    return {
      ok,
      authoritative,
      detail: { url: ok ? consumerUrl : null },
    };
  }

  return Object.freeze({
    checkMerchant,
    verifyAndSeal,
    checkConsumerOnline,
  });
}

const INMEMORY_QR_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVR4nGP4+vUrAAXCAuCuRnaIAAAAAElFTkSuQmCC';

function createMemoryLatch() {
  let resolveFn;
  const latch = { settled: false, value: null, promise: null, resolve: null };
  latch.promise = new Promise((resolve) => { resolveFn = resolve; });
  latch.resolve = (value) => {
    if (latch.settled) return;
    latch.settled = true;
    latch.value = value;
    resolveFn(value);
  };
  return latch;
}

function createMemoryTakeoverChannel({ sessionRecord, clock, onTakeoverClose }) {
  const channel = createDeterministicTakeoverChannel({
    clock,
    onPointer: ({ events, metadata }) => {
      sessionRecord.pointerCalls.push({ events, metadata });
    },
    onText: (validated) => {
      sessionRecord.textCalls.push(validated);
    },
    onKey: (validated) => {
      sessionRecord.keyCalls.push(validated.key);
    },
    onClose: () => {
      sessionRecord.timeline.push('takeover_closed');
      onTakeoverClose?.(sessionRecord.sessionId);
    },
  });
  sessionRecord.frames = channel.frames;
  return channel;
}

async function waitForMemoryLatch({ latch, clock, signal, expiresAt, sessionDeadlineAt }) {
  if (latch.settled) return latch.value;
  const controller = new AbortController();
  const combined = combineAbortSignals(signal, controller.signal);
  const timeoutPromise = (async () => {
    while (!latch.settled && clock.now() < expiresAt) {
      assertAuthTask({ signal: combined, deadlineAt: sessionDeadlineAt, clock });
      const remaining = expiresAt - clock.now();
      if (remaining <= 0) break;
      try {
        await clock.sleep(remaining, combined);
      } catch (error) {
        if (controller.signal.aborted) return null;
        throw error;
      }
    }
    return 'timeout';
  })();
  try {
    const result = await Promise.race([latch.promise, timeoutPromise]);
    assertAuthTask({ signal, deadlineAt: sessionDeadlineAt, clock });
    return result;
  } finally {
    controller.abort();
    await timeoutPromise.catch(() => {});
  }
}

/** Create a deterministic InMemory ConsoleLoginDriverPort double sharing takeover validation and verify contracts. */
export function createInMemoryConsoleLoginDriver({
  seal = createCandidateSeal(),
  authPort = createInMemoryAuthPort({ seal }),
  clock,
  passwordOutcome = { outcome: 'success' },
  smsOutcome = { outcome: 'submitted' },
  qrImage = INMEMORY_QR_IMAGE,
  contextState = { cookies: [{ name: 'PASS_ID', value: 'memory-pass', domain: '.pinduoduo.com', path: '/' }], origins: [] },
  onOpenSession,
  onCaptureQr,
  onSubmitSms,
  onTakeoverClose,
  onPageClose,
  onClose,
} = {}) {
  validateDriverDependencies({ authPort, seal });
  const resolvedClock = resolveClock(clock);
  const sessions = new Map();
  const orderedIds = [];
  const waitingLatches = new Map();

  function waitingLatch(sessionId) {
    let latch = waitingLatches.get(sessionId);
    if (!latch) {
      latch = createMemoryLatch();
      waitingLatches.set(sessionId, latch);
    }
    return latch;
  }

  function waitForWaiting(sessionId) {
    return waitingLatch(sessionId).promise;
  }

  function completeSession(sessionId, outcome = 'success') {
    if (!['success', 'timeout'].includes(outcome)) throw invalidTakeoverInput();
    const record = sessions.get(sessionId);
    if (!record) throw invalidTakeoverInput();
    record.latch.resolve(outcome);
  }

  function emitFrame(sessionId, frame) {
    const record = sessions.get(sessionId);
    record?.frames?.publish(frame);
  }

  async function openSession({ sessionId, mode, ownerTag, deviceState, signal, deadlineAt } = {}) {
    const storageState = validateDriverOpenParams({
      sessionId,
      mode,
      ownerTag,
      deviceState,
      signal,
      deadlineAt,
      clock: resolvedClock,
    });
    const record = {
      sessionId,
      mode,
      ownerTag,
      deviceState: storageState,
      latch: createMemoryLatch(),
      frames: null,
      timeline: ['opened'],
      pointerCalls: [],
      textCalls: [],
      keyCalls: [],
      smsCalls: [],
      closed: false,
    };
    sessions.set(sessionId, record);
    orderedIds.push(sessionId);
    if (onOpenSession) await onOpenSession(record);

    return createDriverSessionHandle({
      signal,
      deadlineAt,
      clock: resolvedClock,
      authPort,
      seal,
      runPassword: async (credential, task) => {
        record.timeline.push('password_attempted');
        return typeof passwordOutcome === 'function'
          ? passwordOutcome(credential, task, record)
          : passwordOutcome;
      },
      runCaptureQr: async () => {
        record.timeline.push('qr_captured');
        if (onCaptureQr) {
          const custom = await onCaptureQr(record);
          if (typeof custom === 'string') return custom;
        }
        return qrImage;
      },
      runOpenTakeover: async () => {
        record.timeline.push('takeover_opened');
        return createMemoryTakeoverChannel({ sessionRecord: record, clock: resolvedClock, onTakeoverClose });
      },
      runSubmitSms: async (code, task) => {
        record.smsCalls.push(code);
        record.timeline.push('sms_submitted');
        if (onSubmitSms) return onSubmitSms(code, task, record);
        return typeof smsOutcome === 'function' ? smsOutcome(code, task, record) : smsOutcome;
      },
      runWaitForAcquisition: ({ signal: waitSignal, expiresAt, sessionDeadlineAt }) => {
        record.timeline.push('waiting');
        waitingLatch(sessionId).resolve(record);
        return waitForMemoryLatch({
          latch: record.latch,
          clock: resolvedClock,
          signal: waitSignal,
          expiresAt,
          sessionDeadlineAt,
        });
      },
      getVerifyTarget: () => ({
        storageState: async () => structuredClone(
          typeof contextState === 'function' ? contextState(record) : contextState,
        ),
      }),
      closePage: () => {
        record.timeline.push('page_closed');
        return onPageClose?.(sessionId);
      },
      closeResources: async () => {
        record.closed = true;
        record.timeline.push('closed');
        record.latch.resolve('cancelled');
        waitingLatch(sessionId).resolve(record);
        await onClose?.(record);
      },
    });
  }

  return Object.freeze({
    openSession,
    completeSession,
    waitForWaiting,
    emitFrame,
    sessions,
    lastSession: () => (orderedIds.length ? sessions.get(orderedIds.at(-1)) : null),
  });
}

export function createTrackedLiveBrowser({ onOpen, trackPages = false } = {}) {
  const base = createInMemoryBrowserRuntime();
  const snapshotCalls = [];
  const closedSessions = [];
  const openCalls = [];
  const pageGotos = [];
  const createdPages = [];
  const closedPages = [];
  let pageSeq = 0;

  function wrapPage(page, isPrimary) {
    const id = ++pageSeq;
    const origGoto = page.goto.bind(page);
    const origClose = page.close.bind(page);
    const record = trackPages ? { id, isPrimary, closed: false } : null;
    if (record) createdPages.push(record);
    return {
      ...page,
      ...(trackPages ? { __pageId: id } : {}),
      async goto(url, opts) {
        pageGotos.push(trackPages ? { pageId: id, url } : url);
        return origGoto(url, opts);
      },
      ...(trackPages ? {
        async close() {
          record.closed = true;
          closedPages.push(record);
          return origClose();
        },
      } : {}),
    };
  }

  return {
    ...base,
    snapshotCalls,
    closedSessions,
    openCalls,
    pageGotos,
    ...(trackPages ? { createdPages, closedPages } : {}),
    async openSession(options = {}) {
      openCalls.push(structuredClone(options));
      if (onOpen) await onOpen(options);
      const real = await base.openSession(options);
      const origCreateSnapshot = real.createSnapshotContext.bind(real);
      const origNewPage = real.context.newPage.bind(real.context);
      const origClose = real.close.bind(real);
      const wrappedContext = {
        ...real.context,
        async newPage() {
          const p = wrapPage(await origNewPage(), false);
          return trackPages ? { ...p, context: () => wrappedContext } : p;
        },
      };
      const wrapped = {
        ...real,
        page: { ...wrapPage(real.page, true), context: () => wrappedContext },
        context: wrappedContext,
        async createSnapshotContext(state) {
          snapshotCalls.push(structuredClone(state));
          return origCreateSnapshot(state);
        },
        async close() {
          closedSessions.push(wrapped);
          return origClose();
        },
      };
      return wrapped;
    },
  };
}

export function createControlledBrowserRuntime({
  getInitialState = () => ({ cookies: [], origins: [] }),
  dynamicState = false,
  shouldFailNewPage = () => false,
  onPageGoto,
  onOpenSession,
  onSnapshot,
  wrapFn = (fn) => fn,
} = {}) {
  const launches = [];
  const snapshots = [];
  const sessions = [];
  const makePage = (context) => ({
    context: () => context,
    close: wrapFn(async () => {}),
    goto: wrapFn(async () => { if (onPageGoto) await onPageGoto(); }),
  });
  const makeContext = (browser, state, readDynamic = false) => {
    const context = {
      session: state,
      browser: () => browser,
      cookies: async () => structuredClone((readDynamic ? getInitialState() : context.session).cookies),
      storageState: async () => structuredClone(readDynamic ? getInitialState() : context.session),
      close: wrapFn(async () => {}),
      newPage: wrapFn(async () => {
        if (shouldFailNewPage()) throw new Error('synthetic private browser error');
        return makePage(context);
      }),
    };
    return context;
  };
  const openSession = async (options = {}) => {
    launches.push(options);
    const browser = {};
    const initial = getInitialState();
    const useDynamic = dynamicState && (options.storageState == null || options.storageState === initial);
    const context = makeContext(browser, structuredClone(options.storageState ?? initial), useDynamic);
    const page = {
      context: () => context,
      goto: wrapFn(async () => {
        if (onPageGoto) await onPageGoto((nextState) => { context.session = structuredClone(nextState); });
      }),
      close: wrapFn(async () => {}),
    };
    let closed = false;
    const session = {
      page,
      context,
      close: wrapFn(async () => {
        if (closed) return;
        closed = true;
        await context.close();
      }),
      createSnapshotContext: async (snapshotState) => {
        const snapCtx = makeContext(browser, structuredClone(snapshotState), false);
        const entry = { input: structuredClone(snapshotState), context: snapCtx };
        snapshots.push(entry);
        if (onSnapshot) onSnapshot(entry);
        return snapCtx;
      },
    };
    const record = { input: structuredClone(options.storageState ?? null), session, context, page };
    sessions.push(record);
    if (onOpenSession) onOpenSession(record);
    return session;
  };
  return {
    launches,
    snapshots,
    sessions,
    openSession,
    withSession: async (options, fn) => fn(await openSession(options)),
    closeAll: async () => {},
  };
}
