import { loadRuntimeConfig } from '../infra/config.js';
import { PddCliError, ExitCodes } from '../infra/errors.js';
import { resolveClock } from '../infra/clock.js';
import { createOutputSink } from '../infra/output-sink.js';
import { createCandidateSeal } from '../infra/candidate-seal.js';
import { SCRAPE_COOLDOWN_PATH } from '../infra/paths.js';
import { createScrapeCooldown } from '../infra/scrape-cooldown.js';
import { registerCloseAllHook } from '../infra/runtime-cleanup.js';
import { createCommandEndpointClient, createEndpointRuntimeState } from '../adapter/endpoint-client.js';
import { parseRuntimeEnv } from './env.js';
import { loadRuntimeBundle } from './load-bundle.js';

const DEFAULT_MAINTENANCE_ENDPOINT_CONFIG = Object.freeze({
  rateLimitQps: 1,
  rateLimitBurst: 2,
  cooldownThreshold: 3,
  cooldownMs: 60_000,
});

const DEFAULT_MAINTENANCE_SCRAPE_COOLDOWN_CONFIG = Object.freeze({
  scrapeSoftBlockThreshold: 2,
  scrapeSoftBlockCooldownMs: 7_200_000,
});

function createScopedBrowserPort(parentBrowser) {
  const scopedSessions = new Set();

  async function openSession(options = {}) {
    const session = await parentBrowser.openSession(options);
    scopedSessions.add(session);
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
      scopedSessions.delete(session);
      await session.close().catch(() => {});
    }
  }

  async function closeAll() {
    const pending = [...scopedSessions];
    scopedSessions.clear();
    await Promise.allSettled(pending.map((session) => session.close()));
  }

  return Object.freeze({
    ...parentBrowser,
    openSession,
    withSession,
    closeAll,
  });
}

function assertRuntimeConfigPolicy(runtimeConfigPolicy) {
  if (runtimeConfigPolicy !== 'required' && runtimeConfigPolicy !== 'maintenance') {
    throw new PddCliError({
      code: 'E_CONFIG_INVALID',
      message: `不支持的 runtimeConfigPolicy: ${String(runtimeConfigPolicy)}`,
      exitCode: ExitCodes.GENERAL,
    });
  }
}

async function resolveCommandRuntimeConfig({ runtimeConfigPolicy, configOptions, overrides }) {
  assertRuntimeConfigPolicy(runtimeConfigPolicy);
  if (runtimeConfigPolicy === 'maintenance') {
    return overrides.runtimeConfig ?? null;
  }

  const loaded = await loadRuntimeConfig(configOptions);
  return overrides.runtimeConfig ? { ...loaded, ...overrides.runtimeConfig } : loaded;
}

function createCommandEndpointPort({ runtimeConfig, transport, clock, overrides }) {
  const effectiveEndpointConfig = {
    ...DEFAULT_MAINTENANCE_ENDPOINT_CONFIG,
    ...(runtimeConfig ?? {}),
  };
  const endpointState = overrides.endpointState ?? createEndpointRuntimeState(effectiveEndpointConfig);
  const endpointPort = overrides.endpoint ?? createCommandEndpointClient({
    runtimeConfig: effectiveEndpointConfig,
    transport,
    endpointState,
    clock,
  });
  return { endpointState, endpointPort };
}

function createLazyScrapeCooldown(options) {
  if (!Number.isInteger(options.threshold) || options.threshold <= 0) {
    throw new TypeError('threshold must be a positive integer');
  }
  if (!Number.isFinite(options.cooldownMs) || options.cooldownMs <= 0) {
    throw new TypeError('cooldownMs must be a positive number');
  }
  let instance = null;
  const getInstance = () => {
    if (!instance) instance = createScrapeCooldown(options);
    return instance;
  };
  return Object.freeze({
    check: () => getInstance().check(),
    recordSoftBlock: (signal) => getInstance().recordSoftBlock(signal),
    recordSuccess: () => getInstance().recordSuccess(),
    status: () => getInstance().status(),
    _reset: () => getInstance()._reset(),
  });
}

function createCommandScrapeCooldown({ parsedEnv, runtimeConfig, clock, overrides }) {
  if (overrides.scrapeCooldown) return overrides.scrapeCooldown;
  const statePath = overrides.scrapeCooldownStatePath !== undefined
    ? overrides.scrapeCooldownStatePath
    : (parsedEnv.mode === 'fixture' ? null : SCRAPE_COOLDOWN_PATH);
  return createLazyScrapeCooldown({
    now: clock.now,
    statePath,
    threshold: runtimeConfig?.scrapeSoftBlockThreshold ?? DEFAULT_MAINTENANCE_SCRAPE_COOLDOWN_CONFIG.scrapeSoftBlockThreshold,
    cooldownMs: runtimeConfig?.scrapeSoftBlockCooldownMs ?? DEFAULT_MAINTENANCE_SCRAPE_COOLDOWN_CONFIG.scrapeSoftBlockCooldownMs,
  });
}

function makeScopeRuntime(shared, parentState) {
  return function scopeRuntime({
    signal = parentState.signal,
    deadlineAt = parentState.deadlineAt,
    correlationId = parentState.correlationId,
  } = {}) {
    const scopedBrowser = createScopedBrowserPort(shared.bundle.browser);
    const scopedPorts = Object.freeze({ ...shared.basePorts, browser: scopedBrowser });
    const closeScope = async () => {
      shared.childClosers.delete(closeScope);
      await scopedBrowser.closeAll();
    };
    shared.childClosers.add(closeScope);

    return createRuntimeView(shared, {
      ports: scopedPorts,
      signal,
      deadlineAt,
      correlationId,
      closeAll: closeScope,
    });
  };
}

function createRuntimeView(shared, viewState) {
  const { ports, signal = null, deadlineAt = null, correlationId = null, closeAll } = viewState;
  const scopeRuntime = makeScopeRuntime(shared, { signal, deadlineAt, correlationId });

  return Object.freeze({
    mode: shared.parsedEnv.mode,
    runtimeConfig: shared.runtimeConfig,
    configOptions: shared.configOptions,
    env: shared.parsedEnv,
    ports,
    outputSink: shared.outputSink,
    clock: shared.clock,
    seal: shared.seal,
    endpointState: shared.endpointState,
    scrapeCooldown: shared.scrapeCooldown,
    passwordLogin: shared.bundle.passwordLogin,
    interactiveLogin: shared.bundle.interactiveLogin,
    fixture: shared.bundle.fixture,
    signal,
    deadlineAt,
    correlationId,
    scopeRuntime,
    closeAll,
  });
}

function registerRootCloser({ childClosers, rootBrowser, bundleBrowser }) {
  let unregisterCleanupHook = () => {};
  const closeAll = async () => {
    unregisterCleanupHook();
    unregisterCleanupHook = () => {};
    const scoped = [...childClosers];
    childClosers.clear();
    await Promise.allSettled([
      ...scoped.map((fn) => fn()),
      rootBrowser.closeAll(),
      typeof bundleBrowser.closeAll === 'function' ? bundleBrowser.closeAll() : Promise.resolve(),
    ]);
  };
  unregisterCleanupHook = registerCloseAllHook(closeAll);
  return closeAll;
}

export async function composeCommandRuntime({
  mode,
  env = process.env,
  overrides = {},
  streams,
  clock: customClock,
  configOptions = {},
  runtimeConfigPolicy = 'required',
} = {}) {
  const parsedEnv = parseRuntimeEnv(env, { mode });
  const clock = resolveClock(customClock);
  const seal = overrides.seal ?? createCandidateSeal();
  const outputSink = overrides.outputSink ?? createOutputSink({ streams, debugRaw: parsedEnv.debugRaw });
  assertRuntimeConfigPolicy(runtimeConfigPolicy);
  const resolvedConfigOptions = { env, ...configOptions };
  const [runtimeConfig, bundle] = await Promise.all([
    resolveCommandRuntimeConfig({
      runtimeConfigPolicy,
      configOptions: resolvedConfigOptions,
      overrides,
    }),
    loadRuntimeBundle({ parsedEnv, seal, clock, env, overrides }),
  ]);
  const { endpointState, endpointPort } = createCommandEndpointPort({
    runtimeConfig,
    transport: bundle.endpointTransport,
    clock,
    overrides,
  });
  const scrapeCooldown = createCommandScrapeCooldown({ parsedEnv, runtimeConfig, clock, overrides });

  const rootBrowser = createScopedBrowserPort(bundle.browser);
  const goodsPublish = overrides.goodsPublish ?? bundle.createGoodsPublishPort?.({
    parsedEnv,
    runtimeConfig,
    clock,
    browserPort: rootBrowser,
    endpointPort,
    scrapeCooldown,
  }) ?? null;
  const basePorts = Object.freeze({
    browser: rootBrowser,
    mall: bundle.mall,
    auth: bundle.auth,
    daemonProcess: bundle.daemonProcess,
    endpoint: endpointPort,
    goodsPublish,
  });
  const childClosers = new Set();
  const closeAll = registerRootCloser({ childClosers, rootBrowser, bundleBrowser: bundle.browser });

  return createRuntimeView({
    parsedEnv,
    runtimeConfig,
    configOptions: resolvedConfigOptions,
    outputSink,
    clock,
    seal,
    endpointState,
    scrapeCooldown,
    bundle,
    basePorts,
    childClosers,
  }, { ports: basePorts, closeAll });
}
