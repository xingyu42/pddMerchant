import { evaluateInMainWorld } from './browser.js';
import { raceWithAbort } from './endpoint-attempt.js';
import { validatePageApiMethod, validatePageApiPayload } from './endpoint-strategy-resolver.js';

const DEFAULT_DISCOVERY_ATTEMPTS = 18;
const DEFAULT_DISCOVERY_BACKOFF_MS = Object.freeze([25, 50, 100, 200]);

export function normalizeDiscovery(discovery = {}) {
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

function isBusinessEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.hasOwn(value, 'success')
    || Object.hasOwn(value, 'errorCode')
    || Object.hasOwn(value, 'error_code');
}

function normalizePageApiResult(result) {
  if (result?.unavailable) {
    return {
      status: null,
      raw: null,
      unavailable: true,
      reason: result.reason ?? 'client-not-found',
    };
  }
  if (result?.ok) {
    return {
      status: result.status,
      raw: isBusinessEnvelope(result.data)
        ? result.data
        : { success: true, errorCode: 0, result: result.data },
    };
  }
  if (result?.transportError) {
    return {
      status: result.status ?? null,
      raw: null,
      transportError: true,
      message: result.errorMessage ?? 'page request client rejected',
    };
  }
  return {
    status: result?.status ?? 200,
    raw: {
      success: false,
      errorCode: result?.errorCode ?? null,
      errorMsg: result?.errorMessage ?? '',
    },
  };
}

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

function discoverRuntimes(capturedRuntimes, probePrefix) {
  const runtimeNames = Object.getOwnPropertyNames(window)
    .filter((key) => key.startsWith('webpackJsonp') || key.startsWith('webpackChunk'));
  let candidateSeen = false;
  for (const globalName of runtimeNames) {
    if (capturedRuntimes.has(globalName)) continue;
    const runtime = window[globalName];
    if (!Array.isArray(runtime) || runtime.push === Array.prototype.push) continue;
    candidateSeen = true;
    try {
      const probeId = `${probePrefix}${Date.now()}_${capturedRuntimes.size}`;
      const webpackRequire = captureRuntime(globalName, runtime, probeId);
      if (webpackRequire) capturedRuntimes.set(globalName, webpackRequire);
    } catch {
      continue;
    }
  }
  return { candidateSeen, runtimeCaptured: capturedRuntimes.size > 0 };
}

async function resolveWebpackTarget({ wait, cacheKey, promiseKey, probePrefix, isValidCached, findTarget, notFoundReason }) {
  async function discover() {
    const capturedRuntimes = new Map();
    const inspectedFactories = new WeakSet();
    let runtimeCandidateSeen = false;
    let runtimeCaptured = false;
    for (let attempt = 0; attempt < wait.attempts; attempt += 1) {
      const discovery = discoverRuntimes(capturedRuntimes, probePrefix);
      runtimeCandidateSeen = discovery.candidateSeen || runtimeCandidateSeen;
      runtimeCaptured = discovery.runtimeCaptured || runtimeCaptured;
      for (const webpackRequire of capturedRuntimes.values()) {
        const found = findTarget(webpackRequire, inspectedFactories);
        if (found) {
          writeWindowSymbol(cacheKey, found);
          return { value: found, reason: null };
        }
      }
      if (attempt < wait.attempts - 1) {
        const delayMs = wait.intervalsMs[Math.min(attempt, wait.intervalsMs.length - 1)];
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    const reason = runtimeCaptured
      ? notFoundReason
      : (runtimeCandidateSeen ? 'runtime-shape-mismatch' : 'runtime-not-found');
    return { value: null, reason };
  }

  if (isValidCached(window[cacheKey])) return { value: window[cacheKey], reason: null };
  const pending = window[promiseKey];
  if (pending && typeof pending.then === 'function') return pending;
  const discoveryPromise = discover();
  writeWindowSymbol(promiseKey, discoveryPromise);
  try {
    return await discoveryPromise;
  } finally {
    if (window[promiseKey] === discoveryPromise) clearWindowSymbol(promiseKey);
  }
}

const WEBPACK_MAIN_WORLD_SOURCE = [
  writeWindowSymbol,
  clearWindowSymbol,
  captureWebpack4Runtime,
  captureWebpack5Runtime,
  captureRuntime,
  discoverRuntimes,
  resolveWebpackTarget,
].map((fn) => fn.toString()).join('\n');

// Compile once at module load in Node so page.evaluate receives a self-contained function (no browser eval/CSP hit).
export function composeWebpackMainWorld(mainFn) {
  return new Function(
    `return async function mainWorldEntry(arg) {\n${WEBPACK_MAIN_WORLD_SOURCE}\nreturn (${mainFn.toString()})(arg, { clearWindowSymbol, resolveWebpackTarget });\n};`,
  )();
}

const runInPageMainWorld = composeWebpackMainWorld(async function runInPageMainWorld(
  { url, method: requestMethod, body, discovery: wait },
  { clearWindowSymbol, resolveWebpackTarget },
) {
  const CLIENT_CACHE_KEY = Symbol.for('pdd.cli.mmsRequestClient');
  const CLIENT_PROMISE_KEY = Symbol.for('pdd.cli.mmsRequestClientPromise');

  function looksLikeMmsRequestClient(exports) {
    return exports
      && typeof exports === 'object'
      && typeof exports.fetch === 'function'
      && typeof exports.post === 'function'
      && typeof exports.get === 'function'
      && typeof exports.put === 'function'
      && typeof exports.del === 'function'
      && typeof exports.redirectToLogin === 'function';
  }

  function findRequestClient(webpackRequire, inspectedFactories) {
    for (const module of Object.values(webpackRequire.c ?? {})) {
      if (looksLikeMmsRequestClient(module?.exports)) {
        return module.exports;
      }
    }

    for (const [moduleId, factory] of Object.entries(webpackRequire.m ?? {})) {
      if (typeof factory !== 'function' || inspectedFactories.has(factory)) continue;
      inspectedFactories.add(factory);
      const source = Function.prototype.toString.call(factory);
      if (!source.includes('redirectToLogin') || !source.includes('Anti-Content')) continue;
      try {
        const exports = webpackRequire(moduleId);
        if (looksLikeMmsRequestClient(exports)) {
          return exports;
        }
      } catch {
        continue;
      }
    }
    return null;
  }

  const { value: client, reason } = await resolveWebpackTarget({
    wait,
    cacheKey: CLIENT_CACHE_KEY,
    promiseKey: CLIENT_PROMISE_KEY,
    probePrefix: '__runtime_probe_',
    isValidCached: looksLikeMmsRequestClient,
    findTarget: findRequestClient,
    notFoundReason: 'client-not-found',
  });
  if (!client) {
    return { unavailable: true, reason };
  }

  try {
    const data = requestMethod === 'GET'
      ? await client.get(url)
      : await client.post(url, body);
    return { ok: true, status: 200, data };
  } catch (error) {
    const statusCandidate = error?.status ?? error?.response?.status;
    const status = Number.isInteger(statusCandidate) ? statusCandidate : null;
    const errorCode = error?.error_code ?? error?.errorCode ?? null;
    const transportError = errorCode == null && !(status != null && status >= 400);
    if (transportError) {
      clearWindowSymbol(CLIENT_CACHE_KEY);
    }
    return {
      ok: false,
      status,
      errorCode,
      errorMessage: error?.error_msg ?? error?.errorMsg ?? error?.message ?? null,
      transportError,
    };
  }
});

export async function executePageApiRequest(
  page,
  { apiUrl, method = 'POST', payload, discovery },
  { signal, timeoutMs } = {},
) {
  const normalizedMethod = validatePageApiMethod(method);
  validatePageApiPayload(normalizedMethod, payload);
  const evaluation = evaluateInMainWorld(page, runInPageMainWorld, {
    url: apiUrl,
    method: normalizedMethod,
    body: payload,
    discovery: normalizeDiscovery(discovery),
  });
  const result = await raceWithAbort(evaluation, { signal, timeoutMs });
  return normalizePageApiResult(result);
}
