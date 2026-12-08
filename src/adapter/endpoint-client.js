import { parseBody } from './xhr-collector.js';
import { PddCliError, ExitCodes } from '../infra/errors.js';
import { getLogger } from '../infra/logger.js';
import { interpretResponse } from './response-interpreter.js';
import { readResponseStatus } from './classify-rate-limit.js';
import { createRateLimiter } from './rate-limiter.js';
import {
  throwIfAborted,
  abortableSleep,
  remainingMs,
  timeoutError,
} from '../infra/abort.js';
import { resolveEndpointStrategy, validatePageApiMethod, validatePageApiPayload } from './endpoint-strategy-resolver.js';
import { executeAttempt, navigatePageWithBudget } from './endpoint-attempt.js';
import { executePageApiRequest } from './page-api-client.js';
import { executeYingxiaoApiRequest } from './yingxiao-api-client.js';

const RETRY_DELAYS_MS = [1000, 2000, 4000];
const REQUIRED_RUNTIME_FIELDS = ['rateLimitQps', 'rateLimitBurst', 'cooldownThreshold', 'cooldownMs'];

function resolveNavUrl(meta, params, ctx) {
  try {
    const raw = meta?.nav?.url;
    return typeof raw === 'function' ? raw(params, ctx) : raw;
  } catch (error) {
    throw new PddCliError({
      code: 'E_USAGE', message: `${meta.name}: nav.url function threw: ${error?.message}`,
      exitCode: ExitCodes.USAGE,
    });
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergePlainObjects(origPayload, payload) {
  const merged = { ...origPayload };
  for (const [key, value] of Object.entries(payload ?? {})) {
    if (isPlainObject(merged[key]) && isPlainObject(value)) {
      merged[key] = mergePlainObjects(merged[key], value);
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

// 超集合并：保留页面 JS 生成的请求体（含 crawlerInfo / Anti-Content 等风控签名），
// buildPayload 的业务字段覆盖页面同名字段；嵌套纯对象递归合并以保留 queryRange
// 等容器内的页面签名字段。非 JSON body（如 multipart）回退到整替模式。
// 参考 src/adapter/goods-publish/draft-editor/save-route.js 的已验证模式。
function mergePayload(origPostData, payload) {
  if (!origPostData) return payload;
  try {
    const origPayload = JSON.parse(origPostData);
    if (isPlainObject(origPayload)) {
      return mergePlainObjects(origPayload, payload);
    }
  } catch {
    return payload;
  }
  return payload;
}

function resolvePageApiUrl(meta, params, ctx) {
  const rawUrl = typeof meta.apiUrl === 'function' ? meta.apiUrl(params, ctx) : meta.apiUrl;
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: `${meta.name}: invalid page-api endpoint spec`,
      hint: '缺少或无效字段: apiUrl',
      detail: { endpoint: meta.name, fields: ['apiUrl'] },
      exitCode: ExitCodes.USAGE,
    });
  }
  return rawUrl;
}

function validatePageApiSpec(meta) {
  const missingFields = [];
  if (typeof meta.buildPayload !== 'function') missingFields.push('buildPayload');
  const hasApiUrl = (typeof meta.apiUrl === 'string' && meta.apiUrl.length > 0) || typeof meta.apiUrl === 'function';
  if (!hasApiUrl) missingFields.push('apiUrl');
  if (missingFields.length > 0) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: `${meta.name}: invalid page-api endpoint spec`,
      hint: `缺少或无效字段: ${missingFields.join(', ')}`,
      detail: { endpoint: meta.name, fields: missingFields },
      exitCode: ExitCodes.USAGE,
    });
  }
  return validatePageApiMethod(meta.method, meta.name);
}

function buildPageApiResponse(page, meta, result, apiUrl = null, { transportLabel = 'page API', transportErrorReason = 'page_api_transport_error' } = {}) {
  if (result.unavailable) {
    throw new PddCliError({
      code: 'E_NETWORK',
      message: `${meta.name}: ${transportLabel} client unavailable`,
      hint: '页面运行时或签名客户端未在等待窗口内就绪；可重试，持续失败时请升级 CLI',
      detail: { endpoint: meta.name, reason: result.reason },
      exitCode: ExitCodes.NETWORK,
    });
  }
  if (result.transportError) {
    throw new PddCliError({
      code: 'E_NETWORK',
      message: `${meta.name}: ${transportLabel} transport failed`,
      hint: '页面请求客户端未返回业务错误码；请重试并检查登录态与网络连通性',
      detail: { endpoint: meta.name, status: result.status, reason: transportErrorReason },
      exitCode: ExitCodes.NETWORK,
    });
  }
  const resolvedApiUrl = result.url ?? apiUrl ?? (typeof meta.apiUrl === 'string' ? meta.apiUrl : '');
  let responseUrl = resolvedApiUrl;
  try {
    const baseUrl = typeof page.url === 'function' ? page.url() : page.url;
    responseUrl = new URL(resolvedApiUrl, baseUrl).href;
  } catch {
    // Relative apiUrl is still useful to error mappers when page.url is unavailable.
  }
  return {
    status: () => result.status,
    ok: () => result.status >= 200 && result.status < 300,
    url: () => responseUrl,
    headers: () => ({ 'content-type': 'application/json' }),
    json: async () => result.raw,
    text: async () => JSON.stringify(result.raw),
  };
}

async function attemptPageApi(meta, params, ctx) {
  const { page, navUrl, pageApiRequest: prepared = null } = ctx;
  const method = prepared?.method ?? validatePageApiSpec(meta);
  const apiUrl = prepared?.apiUrl ?? resolvePageApiUrl(meta, params, ctx);
  const payload = prepared ? prepared.payload : meta.buildPayload(params, ctx);
  if (!prepared) validatePageApiPayload(method, payload, meta.name);
  await navigatePageWithBudget(page, navUrl, meta, ctx, { skipIfSameOrigin: true });
  throwIfAborted(ctx.signal);
  const requestBudgetMs = remainingMs(ctx);
  if (requestBudgetMs === 0) throw timeoutError();

  let result;
  try {
    result = await executePageApiRequest(
      page,
      { apiUrl, method, payload },
      { signal: ctx.signal, timeoutMs: requestBudgetMs },
    );
  } catch (err) {
    if (err instanceof PddCliError) throw err;
    throw new PddCliError({
      code: 'E_NETWORK',
      message: `${meta.name}: page API execution failed: ${err?.message ?? 'unknown error'}`,
      hint: '页面执行上下文或网络请求失败；请重试并检查登录态与网络连通性',
      detail: { endpoint: meta.name },
      exitCode: ExitCodes.NETWORK,
    });
  }
  return buildPageApiResponse(page, meta, result, apiUrl);
}

async function attemptYingxiaoApi(meta, params, ctx) {
  const { page, navUrl, pageApiRequest: prepared = null } = ctx;
  const method = prepared?.method ?? validatePageApiSpec(meta);
  const apiUrl = prepared?.apiUrl ?? resolvePageApiUrl(meta, params, ctx);
  const payload = prepared ? prepared.payload : meta.buildPayload(params, ctx);
  if (!prepared) validatePageApiPayload(method, payload, meta.name);
  await navigatePageWithBudget(page, navUrl, meta, ctx, { skipIfSameOrigin: true });
  throwIfAborted(ctx.signal);
  const requestBudgetMs = remainingMs(ctx);
  if (requestBudgetMs === 0) throw timeoutError();

  let result;
  try {
    result = await executeYingxiaoApiRequest(
      page,
      { apiUrl, method, payload, mallId: ctx.mallId, referer: meta.referer },
      { signal: ctx.signal, timeoutMs: requestBudgetMs, deadlineAt: ctx.deadlineAt, clock: ctx.clock },
    );
  } catch (err) {
    if (err instanceof PddCliError) throw err;
    throw new PddCliError({
      code: 'E_NETWORK',
      message: `${meta.name}: yingxiao API execution failed: ${err?.message ?? 'unknown error'}`,
      hint: '推广接口请求失败；请重试并检查登录态与网络连通性',
      detail: { endpoint: meta.name },
      exitCode: ExitCodes.NETWORK,
    });
  }
  return buildPageApiResponse(page, meta, result, apiUrl, {
    transportLabel: 'yingxiao API',
    transportErrorReason: 'yingxiao_api_transport_error',
  });
}

async function attemptFetch(meta, params, ctx) {
  const payload = meta.buildPayload(params, ctx);
  let routeHandler;

  return executeAttempt({
    meta,
    params,
    ctx,
    transport: {
      prepare: async (attemptPage) => {
        routeHandler = async (route) => {
          const origPostData = route.request().postData();
          const merged = mergePayload(origPostData, payload);
          await route.continue({ postData: JSON.stringify(merged) });
        };
        await attemptPage.route(meta.urlPattern, routeHandler);
      },
      cleanup: async (attemptPage) => {
        if (routeHandler) {
          await attemptPage.unroute(meta.urlPattern, routeHandler).catch((err) => {
            ctx.log.debug({ err: err?.message, endpoint: meta?.name }, 'endpoint-client: unroute failed');
          });
        }
      },
    },
  });
}

function attemptLegacy(meta, params, ctx) {
  return executeAttempt({ meta, params, ctx });
}

function attemptLiveOnce(meta, params, ctx) {
  const { strategy } = resolveEndpointStrategy(meta);
  if (strategy === 'page-api') {
    return attemptPageApi(meta, params, ctx);
  }
  if (strategy === 'yingxiao-api') {
    return attemptYingxiaoApi(meta, params, ctx);
  }
  if (strategy === 'fetch') {
    return attemptFetch(meta, params, ctx);
  }
  return attemptLegacy(meta, params, ctx);
}

export function createLiveEndpointTransport({ pageSession } = {}) {
  return {
    requiresPage: true,
    skipRateLimit: false,
    async send(spec, params = {}, ctx = {}) {
      if (!ctx.page) {
        throw new PddCliError({
          code: 'E_USAGE',
          message: 'EndpointClient.execute: page and spec are required',
          exitCode: ExitCodes.USAGE,
        });
      }
      const attemptCtx = {
        ...ctx,
        log: ctx.log ?? getLogger(),
        navUrl: Object.hasOwn(ctx, 'navUrl') ? ctx.navUrl : resolveNavUrl(spec, params, ctx),
        pageSession: ctx.pageSession ?? pageSession ?? null,
      };
      const response = await attemptLiveOnce(spec, params, attemptCtx);
      const status = readResponseStatus(response);
      const raw = [401, 403, 429].includes(status) ? null : await parseBody(response);
      return { status, raw, response };
    },
  };
}

function missingRuntimeConfig(fields) {
  return new PddCliError({
    code: 'E_CONFIG_INVALID',
    message: 'Runtime configuration was not provided to the endpoint client',
    hint: 'Load config through the CLI runtime before creating shared adapters',
    detail: { source: 'runtime', reason: 'fields_missing', fields },
    exitCode: ExitCodes.GENERAL,
  });
}

export function createEndpointRuntimeState(runtimeConfig) {
  const missing = REQUIRED_RUNTIME_FIELDS.filter((field) => runtimeConfig?.[field] == null);
  if (missing.length > 0) throw missingRuntimeConfig(missing);
  return {
    limiter: createRateLimiter({
      qps: runtimeConfig.rateLimitQps,
      burst: runtimeConfig.rateLimitBurst,
    }),
    cooldownState: {
      map: new Map(),
      threshold: runtimeConfig.cooldownThreshold,
      ms: runtimeConfig.cooldownMs,
    },
  };
}

export function createCommandEndpointClient({ runtimeConfig, transport, endpointState, clock } = {}) {
  if (endpointState) {
    return new EndpointClient({ transport, ...endpointState, clock });
  }
  if (runtimeConfig) {
    return new EndpointClient({ transport, ...createEndpointRuntimeState(runtimeConfig), clock });
  }
  const fail = async () => {
    throw missingRuntimeConfig(REQUIRED_RUNTIME_FIELDS);
  };
  return { call: fail, execute: fail };
}

export class EndpointClient {
  constructor({
    transport,
    limiter,
    cooldownState,
    skipRateLimit = Boolean(transport?.skipRateLimit),
    requirePage = Boolean(transport?.requiresPage),
    clock,
  } = {}) {
    if (!transport || typeof transport.send !== 'function') {
      throw new PddCliError({
        code: 'E_CONFIG_INVALID',
        message: 'EndpointClient requires an EndpointTransportPort with send()',
        hint: 'Provide a transport implementing send(spec, params, ctx)',
        detail: { source: 'runtime', reason: 'transport_missing' },
        exitCode: ExitCodes.GENERAL,
      });
    }
    this._transport = transport;
    this._limiter = limiter;
    this._cooldownState = cooldownState ?? { map: new Map(), threshold: undefined, ms: undefined };
    this._skipRateLimit = Boolean(skipRateLimit);
    this._requirePage = Boolean(requirePage);
    this._now = clock?.now ?? Date.now;
    this._sleep = clock?.sleep ?? abortableSleep;
  }

  async call(spec, params = {}, ctx = {}) {
    const { data } = await this.execute(spec, params, ctx);
    return data;
  }

  async execute(spec, params = {}, ctx = {}) {
    const meta = spec;
    const page = ctx.page;
    const log = ctx.log ?? getLogger();

    if (!meta || (this._requirePage && !page)) {
      throw new PddCliError({
        code: 'E_USAGE',
        message: 'EndpointClient.execute: page and spec are required',
        exitCode: ExitCodes.USAGE,
      });
    }

    const startedAt = this._now();

    const cooldownRemaining = this._cooldownRemainingMs(meta.name);
    if (cooldownRemaining > 0) {
      throw new PddCliError({
        code: 'E_RATE_LIMIT',
        message: `${meta.name}: in cooldown, ${Math.ceil(cooldownRemaining / 1000)}s remaining`,
        hint: '连续限流触发冷却期，已跳过请求；请稍后重试',
        detail: { endpoint: meta.name, cooldown_remaining_ms: cooldownRemaining, cooldown_triggered: true },
        exitCode: ExitCodes.RATE_LIMIT,
      });
    }

    let limiterWaitMs = 0;
    if (this._limiter && !this._skipRateLimit) {
      const { waitMs } = await this._limiter.acquire(meta.name, { signal: ctx.signal });
      limiterWaitMs = waitMs;
    }

    try {
      const { normalized, attempts } = await this._executeWithRetry(page, meta, params, ctx, log, startedAt);
      this._recordSuccess(meta.name);
      return {
        data: normalized,
        meta: {
          attempt: attempts,
          limiter_wait_ms: limiterWaitMs,
          endpoint: meta.name,
          correlation_id: ctx.correlation_id,
        },
      };
    } catch (err) {
      if (err instanceof PddCliError && err.code === 'E_RATE_LIMIT') {
        this._recordRateLimitFailure(meta.name);
      }
      throw err;
    }
  }

  _cooldownRemainingMs(name, now = this._now()) {
    const state = this._cooldownState.map.get(name);
    if (!state?.cooldownUntil) return 0;
    const remaining = state.cooldownUntil - now;
    if (remaining <= 0) {
      this._cooldownState.map.delete(name);
      return 0;
    }
    return remaining;
  }

  _recordRateLimitFailure(name) {
    if (!Number.isInteger(this._cooldownState.threshold) || this._cooldownState.threshold <= 0
      || !Number.isFinite(this._cooldownState.ms) || this._cooldownState.ms <= 0) {
      throw new PddCliError({
        code: 'E_CONFIG_INVALID',
        message: 'Endpoint cooldown runtime configuration is missing',
        detail: { source: 'runtime', reason: 'fields_missing', fields: ['cooldownThreshold', 'cooldownMs'] },
        exitCode: ExitCodes.GENERAL,
      });
    }
    const prev = this._cooldownState.map.get(name);
    const failures = (prev?.consecutiveFailures ?? 0) + 1;
    const state = { consecutiveFailures: failures, cooldownUntil: prev?.cooldownUntil ?? 0 };
    if (failures >= this._cooldownState.threshold) {
      state.cooldownUntil = this._now() + this._cooldownState.ms;
    }
    this._cooldownState.map.set(name, state);
    return state;
  }

  _recordSuccess(name) {
    this._cooldownState.map.delete(name);
  }

  async send(spec, params = {}, ctx = {}) {
    let pageApiRequest = null;
    const { strategy } = resolveEndpointStrategy(spec);
    if (strategy === 'page-api' || strategy === 'yingxiao-api') {
      const method = validatePageApiSpec(spec);
      const apiUrl = resolvePageApiUrl(spec, params, ctx);
      const payload = spec.buildPayload(params, ctx);
      validatePageApiPayload(method, payload, spec.name);
      pageApiRequest = { apiUrl, method, payload };
    }
    return this._transport.send(spec, params, {
      ...ctx,
      ...(pageApiRequest ? { pageApiRequest } : {}),
    });
  }

  async _executeWithRetry(page, meta, params, ctx, log, startedAt) {
    const navUrl = resolveNavUrl(meta, params, ctx);
    let attempt = 0;
    while (true) {
      throwIfAborted(ctx.signal);
      const { status, raw, response } = await this.send(meta, params, { ...ctx, page, log, navUrl });
      if (status === 429 && attempt < RETRY_DELAYS_MS.length) {
        const delay = RETRY_DELAYS_MS[attempt];
        log.debug({ endpoint: meta.name, attempt: attempt + 1, delay }, 'HTTP 429, backing off');
        attempt += 1;
        await this._sleep(delay, ctx.signal);
        continue;
      }
      const normalized = interpretResponse(meta, { status, raw, response, url: navUrl, retries: attempt, params });
      log.debug({
        endpoint: meta.name,
        latency_ms: this._now() - startedAt,
        attempts: attempt + 1,
      }, 'endpoint completed');

      return { normalized, attempts: attempt + 1 };
    }
  }
}

export class PlaywrightEndpointClient extends EndpointClient {
  constructor({ pageSession, transport, ...rest } = {}) {
    super({
      ...rest,
      transport: transport ?? createLiveEndpointTransport({ pageSession }),
    });
  }
}
