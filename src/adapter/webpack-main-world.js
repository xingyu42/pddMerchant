// Single self-contained function serialized by page.evaluate() into Chromium's main world.
// Keep all helpers nested here with zero module-scope references and zero dynamic codegen.
export async function runWebpackMainWorld(arg) {
  const { mode, discovery: wait } = arg ?? {};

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

  async function discoverTarget(spec) {
    const capturedRuntimes = new Map();
    const inspectedFactories = new WeakSet();
    let runtimeCandidateSeen = false;
    let runtimeCaptured = false;

    for (let attempt = 0; attempt < wait.attempts; attempt += 1) {
      const discovery = discoverRuntimes(capturedRuntimes, spec.probePrefix);
      runtimeCandidateSeen = discovery.candidateSeen || runtimeCandidateSeen;
      runtimeCaptured = discovery.runtimeCaptured || runtimeCaptured;

      for (const webpackRequire of capturedRuntimes.values()) {
        const found = spec.find(webpackRequire, inspectedFactories);
        if (found) {
          writeWindowSymbol(spec.cacheKey, found);
          return { target: found, reason: null };
        }
      }

      if (attempt < wait.attempts - 1) {
        const delayMs = wait.intervalsMs[Math.min(attempt, wait.intervalsMs.length - 1)];
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    const reason = runtimeCaptured
      ? spec.notFoundReason
      : (runtimeCandidateSeen ? 'runtime-shape-mismatch' : 'runtime-not-found');
    return { target: null, reason };
  }

  async function resolveTarget(spec) {
    if (spec.isValid(window[spec.cacheKey])) {
      return { target: window[spec.cacheKey], reason: null };
    }
    const pending = window[spec.promiseKey];
    if (pending && typeof pending.then === 'function') {
      return pending;
    }
    const discoveryPromise = discoverTarget(spec);
    writeWindowSymbol(spec.promiseKey, discoveryPromise);
    try {
      return await discoveryPromise;
    } finally {
      if (window[spec.promiseKey] === discoveryPromise) {
        clearWindowSymbol(spec.promiseKey);
      }
    }
  }

  if (mode === 'page-api') {
    const { url, method: requestMethod, body } = arg;
    const cacheKey = Symbol.for('pdd.cli.mmsRequestClient');
    const promiseKey = Symbol.for('pdd.cli.mmsRequestClientPromise');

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

    const { target: client, reason } = await resolveTarget({
      cacheKey,
      promiseKey,
      probePrefix: '__runtime_probe_',
      notFoundReason: 'client-not-found',
      isValid: looksLikeMmsRequestClient,
      find: findRequestClient,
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
        clearWindowSymbol(cacheKey);
      }
      return {
        ok: false,
        status,
        errorCode,
        errorMessage: error?.error_msg ?? error?.errorMsg ?? error?.message ?? null,
        transportError,
      };
    }
  }

  if (mode === 'anti-content') {
    const cacheKey = Symbol.for('pdd.cli.mmsAntiContentCtor');
    const promiseKey = Symbol.for('pdd.cli.mmsAntiContentCtorPromise');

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

    function resolveHintedAntiCtor(webpackRequire, inspectedFactories) {
      const hintedId = findHintedAntiModuleId(webpackRequire, inspectedFactories);
      if (!hintedId) return null;
      try {
        return unwrapCtor(webpackRequire(hintedId));
      } catch {
        return null;
      }
    }

    const { target: Ctor, reason } = await resolveTarget({
      cacheKey,
      promiseKey,
      probePrefix: '__anti_runtime_probe_',
      notFoundReason: 'anti-content-not-found',
      isValid: (value) => typeof value === 'function',
      find: (webpackRequire, inspectedFactories) => (
        resolveHintedAntiCtor(webpackRequire, inspectedFactories)
        ?? findCachedAntiCtor(webpackRequire)
      ),
    });
    if (!Ctor) return { ok: false, token: null, reason };

    try {
      const token = await packWithCtor(Ctor);
      if (typeof token === 'string' && token.length > 0) {
        return { ok: true, token, reason: null };
      }
      clearWindowSymbol(cacheKey);
      return { ok: false, token: null, reason: 'anti-content-empty' };
    } catch {
      clearWindowSymbol(cacheKey);
      return { ok: false, token: null, reason: 'anti-content-failed' };
    }
  }

  return { unavailable: true, reason: 'invalid-main-world-mode' };
}
