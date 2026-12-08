import { evaluateInMainWorld } from './browser.js';
import { raceWithAbort } from './endpoint-attempt.js';
import { validatePageApiMethod, validatePageApiPayload } from './endpoint-strategy-resolver.js';
import { executePageApiRequest } from './page-api-client.js';
import { PddCliError } from '../infra/errors.js';
import { remainingMs, throwIfAborted, timeoutError } from '../infra/abort.js';

export const YINGXIAO_ORIGIN = 'https://yingxiao.pinduoduo.com';
export const YINGXIAO_REPORT_OVERVIEW_URL = `${YINGXIAO_ORIGIN}/goods/report/promotion/overView`;
const YINGXIAO_SUB_SYSTEM_ID = 7;
const GENERATE_ACCESS_TOKEN_URL = '/janus/api/subSystem/generateAccessToken';
const GET_TOKEN_URL = `${YINGXIAO_ORIGIN}/mms-gateway/user/getToken`;

const DEFAULT_DISCOVERY_ATTEMPTS = 18;
const DEFAULT_DISCOVERY_BACKOFF_MS = Object.freeze([25, 50, 100, 200]);
const readySessions = new WeakMap();

function normalizeDiscovery(discovery = {}) {
  const hasExplicitInterval = Number.isFinite(discovery.intervalMs) && discovery.intervalMs >= 0;
  return {
    attempts: Number.isInteger(discovery.attempts) && discovery.attempts > 0
      ? discovery.attempts
      : DEFAULT_DISCOVERY_ATTEMPTS,
    intervalsMs: hasExplicitInterval
      ? [discovery.intervalMs]
      : [...DEFAULT_DISCOVERY_BACKOFF_MS],
  };
}

function resolveMallKey(mallId) {
  if (mallId == null) return '__default__';
  const text = String(mallId).trim();
  return text.length > 0 ? text : '__default__';
}

function getContextSessionMap(context) {
  let map = readySessions.get(context);
  if (!map) {
    map = new Map();
    readySessions.set(context, map);
  }
  return map;
}

export function invalidateYingxiaoSession(context, mallId) {
  if (!context || typeof context !== 'object') return;
  const map = readySessions.get(context);
  if (!map) return;
  if (mallId === undefined) {
    map.clear();
    return;
  }
  map.delete(resolveMallKey(mallId));
}

function resolveDeadlineAt({ timeoutMs, deadlineAt, clock } = {}) {
  const nowFn = clock?.now ?? Date.now;
  const fromTimeout = Number.isFinite(timeoutMs) ? nowFn() + Math.max(0, timeoutMs) : null;
  if (deadlineAt != null && fromTimeout != null) return Math.min(deadlineAt, fromTimeout);
  return deadlineAt ?? fromTimeout;
}

function resolveRemainingBudget({ signal, deadlineAt, clock } = {}) {
  throwIfAborted(signal);
  const budget = deadlineAt != null ? remainingMs({ deadlineAt, clock }) : Infinity;
  if (budget === 0) throw timeoutError();
  return budget;
}

function resolveYingxiaoUrl(apiUrl) {
  if (/^https?:\/\//i.test(apiUrl)) return apiUrl;
  return `${YINGXIAO_ORIGIN}${apiUrl.startsWith('/') ? apiUrl : `/${apiUrl}`}`;
}

async function runAntiContentInMainWorld({ discovery: wait }) {
  const CTOR_CACHE_KEY = Symbol.for('pdd.cli.mmsAntiContentCtor');
  const CTOR_PROMISE_KEY = Symbol.for('pdd.cli.mmsAntiContentCtorPromise');

  function writeWindowSymbol(key, value) {
    try {
      Object.defineProperty(window, key, {
        value,
        configurable: true,
        writable: true,
        enumerable: false,
      });
    } catch {
      return;
    }
  }

  function clearWindowSymbol(key) {
    try {
      delete window[key];
    } catch {
      return;
    }
  }

  function captureWebpack4Runtime(runtime, probeId) {
    const captured = { webpackRequire: null };
    runtime.push([
      [],
      {
        [probeId]: function capture(module, exports, webpackRequire) {
          captured.webpackRequire = webpackRequire;
        },
      },
      [[probeId]],
    ]);
    if (captured.webpackRequire) {
      delete captured.webpackRequire.c?.[probeId];
      delete captured.webpackRequire.m?.[probeId];
    }
    return captured.webpackRequire;
  }

  function captureWebpack5Runtime(runtime) {
    const captured = { webpackRequire: null };
    runtime.push([[], {}, (webpackRequire) => {
      captured.webpackRequire = webpackRequire;
    }]);
    return captured.webpackRequire;
  }

  function captureRuntime(globalName, runtime, probeId) {
    if (runtime.push === Array.prototype.push) return null;
    if (globalName.startsWith('webpackChunk')) return captureWebpack5Runtime(runtime);
    return captureWebpack4Runtime(runtime, probeId);
  }

  function discoverRuntimes(capturedRuntimes) {
    const runtimeNames = Object.getOwnPropertyNames(window)
      .filter((key) => key.startsWith('webpackJsonp') || key.startsWith('webpackChunk'));
    let candidateSeen = false;
    for (const globalName of runtimeNames) {
      if (capturedRuntimes.has(globalName)) continue;
      const runtime = window[globalName];
      if (!Array.isArray(runtime) || runtime.push === Array.prototype.push) continue;
      candidateSeen = true;
      try {
        const probeId = `__anti_runtime_probe_${Date.now()}_${capturedRuntimes.size}`;
        const webpackRequire = captureRuntime(globalName, runtime, probeId);
        if (webpackRequire) capturedRuntimes.set(globalName, webpackRequire);
      } catch {
        continue;
      }
    }
    return { candidateSeen, runtimeCaptured: capturedRuntimes.size > 0 };
  }

  function unwrapCtor(raw) {
    const candidate = typeof raw === 'function' ? raw : raw?.default;
    return typeof candidate === 'function' ? candidate : null;
  }

  async function packWithCtor(Ctor) {
    const instance = new Ctor({ serverTime: Date.now() });
    if (typeof instance?.messagePack === 'function') {
      return instance.messagePack();
    }
    if (typeof instance?.messagePackSync === 'function') {
      return instance.messagePackSync();
    }
    return null;
  }

  function findHintedAntiModuleId(webpackRequire, inspectedFactories) {
    for (const factory of Object.values(webpackRequire.m ?? {})) {
      if (typeof factory !== 'function' || inspectedFactories.has(factory)) continue;
      inspectedFactories.add(factory);
      const source = Function.prototype.toString.call(factory);
      if (!source.includes('redirectToLogin') || !source.includes('Anti-Content') || !source.includes('messagePack')) {
        continue;
      }
      const match = source.match(/\.t\.bind\(null,["']([^"']+)["'],7\)/);
      if (match) return match[1];
    }
    return null;
  }

  function findCachedAntiCtor(webpackRequire) {
    for (const mod of Object.values(webpackRequire.c ?? {})) {
      const Ctor = unwrapCtor(mod?.exports);
      if (!Ctor || !Ctor.prototype) continue;
      if (typeof Ctor.prototype.messagePack === 'function' || typeof Ctor.prototype.messagePackSync === 'function') {
        return Ctor;
      }
    }
    return null;
  }

  async function discoverCtor() {
    const capturedRuntimes = new Map();
    const inspectedFactories = new WeakSet();
    let runtimeCandidateSeen = false;
    let runtimeCaptured = false;

    for (let attempt = 0; attempt < wait.attempts; attempt += 1) {
      const discovery = discoverRuntimes(capturedRuntimes);
      runtimeCandidateSeen = discovery.candidateSeen || runtimeCandidateSeen;
      runtimeCaptured = discovery.runtimeCaptured || runtimeCaptured;

      for (const webpackRequire of capturedRuntimes.values()) {
        const hintedId = findHintedAntiModuleId(webpackRequire, inspectedFactories);
        if (hintedId) {
          try {
            const Ctor = unwrapCtor(webpackRequire(hintedId));
            if (Ctor) {
              writeWindowSymbol(CTOR_CACHE_KEY, Ctor);
              return { Ctor, reason: null };
            }
          } catch {
            // Fall through to cached constructor check.
          }
        }
        const cachedCtor = findCachedAntiCtor(webpackRequire);
        if (cachedCtor) {
          writeWindowSymbol(CTOR_CACHE_KEY, cachedCtor);
          return { Ctor: cachedCtor, reason: null };
        }
      }

      if (attempt < wait.attempts - 1) {
        const delayMs = wait.intervalsMs[Math.min(attempt, wait.intervalsMs.length - 1)];
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    const reason = runtimeCaptured
      ? 'anti-content-not-found'
      : (runtimeCandidateSeen ? 'runtime-shape-mismatch' : 'runtime-not-found');
    return { Ctor: null, reason };
  }

  async function resolveCtor() {
    if (typeof window[CTOR_CACHE_KEY] === 'function') {
      return { Ctor: window[CTOR_CACHE_KEY], reason: null };
    }
    const pending = window[CTOR_PROMISE_KEY];
    if (pending && typeof pending.then === 'function') {
      return pending;
    }
    const promise = discoverCtor();
    writeWindowSymbol(CTOR_PROMISE_KEY, promise);
    try {
      return await promise;
    } finally {
      if (window[CTOR_PROMISE_KEY] === promise) {
        clearWindowSymbol(CTOR_PROMISE_KEY);
      }
    }
  }

  const { Ctor, reason } = await resolveCtor();
  if (!Ctor) return { ok: false, token: null, reason };

  try {
    const token = await packWithCtor(Ctor);
    if (typeof token === 'string' && token.length > 0) {
      return { ok: true, token, reason: null };
    }
    clearWindowSymbol(CTOR_CACHE_KEY);
    return { ok: false, token: null, reason: 'anti-content-empty' };
  } catch {
    clearWindowSymbol(CTOR_CACHE_KEY);
    return { ok: false, token: null, reason: 'anti-content-failed' };
  }
}

export async function generateAntiContent(page, { discovery, signal, timeoutMs, deadlineAt, clock } = {}) {
  const effectiveDeadlineAt = resolveDeadlineAt({ timeoutMs, deadlineAt, clock });
  const budget = resolveRemainingBudget({ signal, deadlineAt: effectiveDeadlineAt, clock });
  const evaluation = evaluateInMainWorld(page, runAntiContentInMainWorld, {
    discovery: normalizeDiscovery(discovery),
  });
  return raceWithAbort(evaluation, { signal, timeoutMs: budget });
}

async function exchangeYingxiaoToken(page, context, { discovery, signal, deadlineAt, clock } = {}) {
  const tokenBudget = resolveRemainingBudget({ signal, deadlineAt, clock });
  const genRes = await executePageApiRequest(
    page,
    {
      apiUrl: GENERATE_ACCESS_TOKEN_URL,
      method: 'POST',
      payload: { redirectUrl: YINGXIAO_REPORT_OVERVIEW_URL },
      discovery,
    },
    { signal, timeoutMs: tokenBudget },
  );
  if (genRes?.unavailable) {
    return { ok: false, unavailable: true, reason: genRes.reason ?? 'client-not-found' };
  }
  if (genRes?.transportError) {
    return { ok: false, transportError: true, status: genRes.status ?? null };
  }
  if (genRes?.status === 401 || genRes?.status === 403) {
    return { ok: false, status: genRes.status, raw: genRes.raw ?? null };
  }
  const accessToken = genRes?.raw?.result?.accessToken;
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    return {
      ok: false,
      status: genRes?.status ?? 200,
      raw: genRes?.raw ?? null,
      unavailable: genRes?.raw?.success !== false,
      reason: 'access-token-missing',
    };
  }

  const exchangeBudget = resolveRemainingBudget({ signal, deadlineAt, clock });
  let response;
  try {
    const requestOptions = {
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
        Referer: YINGXIAO_REPORT_OVERVIEW_URL,
        Origin: YINGXIAO_ORIGIN,
      },
      data: {
        accessToken,
        subSystemId: YINGXIAO_SUB_SYSTEM_ID,
      },
      ...(Number.isFinite(exchangeBudget) ? { timeout: exchangeBudget } : {}),
    };
    response = await raceWithAbort(
      context.request.post(GET_TOKEN_URL, requestOptions),
      { signal, timeoutMs: exchangeBudget },
    );
  } catch (err) {
    throwIfAborted(signal);
    if (err instanceof PddCliError) throw err;
    return { ok: false, transportError: true, status: null };
  }

  const status = typeof response?.status === 'function' ? response.status() : response?.status ?? null;
  const raw = status === 401 || status === 403 || status === 429
    ? null
    : await response.json().catch(() => null);
  if (status == null || status < 200 || status >= 300 || raw?.success === false) {
    return { ok: false, status, raw };
  }
  return { ok: true };
}

async function ensureYingxiaoSession(page, context, { mallId, discovery, signal, deadlineAt, clock } = {}) {
  const mallKey = resolveMallKey(mallId);
  const map = getContextSessionMap(context);
  const existing = map.get(mallKey);
  if (existing) return existing;

  const pending = (async () => {
    const outcome = await exchangeYingxiaoToken(page, context, {
      discovery, signal, deadlineAt, clock,
    });
    if (!outcome.ok) {
      if (map.get(mallKey) === pending) map.delete(mallKey);
    }
    return outcome;
  })().catch((error) => {
    if (map.get(mallKey) === pending) map.delete(mallKey);
    throw error;
  });

  map.set(mallKey, pending);
  return pending;
}

function shouldInvalidateSession(status, raw) {
  if (status === 401 || status === 403) return true;
  const code = raw?.error_code ?? raw?.errorCode;
  return code != null && String(code) === '54001';
}

export async function executeYingxiaoApiRequest(
  page,
  { apiUrl, method = 'POST', payload, mallId, referer = YINGXIAO_REPORT_OVERVIEW_URL, discovery } = {},
  { signal, timeoutMs, deadlineAt, clock } = {},
) {
  const normalizedMethod = validatePageApiMethod(method);
  validatePageApiPayload(normalizedMethod, payload);

  const context = typeof page?.context === 'function' ? page.context() : null;
  const requester = context?.request;
  const requestFn = normalizedMethod === 'GET' ? requester?.get : requester?.post;
  if (typeof requestFn !== 'function') {
    return { status: null, raw: null, unavailable: true, reason: 'request-context-unavailable' };
  }

  const effectiveDeadlineAt = resolveDeadlineAt({ timeoutMs, deadlineAt, clock });
  const session = await ensureYingxiaoSession(page, context, {
    mallId, discovery, signal, deadlineAt: effectiveDeadlineAt, clock,
  });
  if (!session.ok) {
    if (session.unavailable) {
      return { status: null, raw: null, unavailable: true, reason: session.reason ?? 'yingxiao-session-unavailable' };
    }
    if (session.transportError) {
      return { status: session.status ?? null, raw: null, transportError: true };
    }
    return { status: session.status ?? 200, raw: session.raw ?? null };
  }

  const anti = await generateAntiContent(page, { discovery, signal, deadlineAt: effectiveDeadlineAt, clock });
  if (!anti?.ok || typeof anti.token !== 'string') {
    return { status: null, raw: null, unavailable: true, reason: anti?.reason ?? 'anti-content-unavailable' };
  }

  const fullUrl = resolveYingxiaoUrl(apiUrl);
  const requestBudget = resolveRemainingBudget({ signal, deadlineAt: effectiveDeadlineAt, clock });
  const headers = {
    'Content-Type': 'application/json;charset=UTF-8',
    Referer: referer,
    Origin: YINGXIAO_ORIGIN,
    'anti-content': anti.token,
  };
  const requestOptions = {
    headers,
    ...(normalizedMethod === 'POST' ? { data: { crawlerInfo: anti.token, ...(payload ?? {}) } } : {}),
    ...(Number.isFinite(requestBudget) ? { timeout: requestBudget } : {}),
  };

  let response;
  try {
    response = await raceWithAbort(
      requestFn.call(requester, fullUrl, requestOptions),
      { signal, timeoutMs: requestBudget },
    );
  } catch (err) {
    throwIfAborted(signal);
    if (err instanceof PddCliError) throw err;
    return { status: null, raw: null, transportError: true };
  }

  const status = typeof response?.status === 'function' ? response.status() : response?.status ?? null;
  const raw = status === 401 || status === 403 || status === 429
    ? null
    : await response.json().catch(() => null);
  if (shouldInvalidateSession(status, raw)) {
    invalidateYingxiaoSession(context, mallId);
  }
  return { status, raw, url: fullUrl };
}
