import { throwIfAborted, timeoutError } from '../infra/abort.js';

function canonicalJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
    throw new TypeError(`Unsupported cache key value type: ${typeof value}`);
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return 'null';
}

function resolveMallKey(ctx, fallbackMallId) {
  const raw = ctx?.mallId ?? fallbackMallId;
  if (raw == null) return '__default__';
  const text = String(raw).trim();
  return text.length > 0 ? text : '__default__';
}

function buildCacheKey(spec, params, ctx, fallbackMallId) {
  try {
    const mallKey = resolveMallKey(ctx, fallbackMallId);
    const method = String(spec.method ?? 'POST').toUpperCase();
    const apiUrl = typeof spec.apiUrl === 'function' ? spec.apiUrl(params, ctx) : (spec.apiUrl ?? '');
    const requestInput = typeof spec.buildPayload === 'function'
      ? spec.buildPayload(params, ctx)
      : (params ?? {});
    return canonicalJson([mallKey, spec.name, method, apiUrl, requestInput]);
  } catch {
    return null;
  }
}

function cloneCachedValue(value) {
  if (value == null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

async function waitWithSignal(promise, signal) {
  throwIfAborted(signal);
  if (!signal) return promise;
  let onAbort;
  const aborted = new Promise((_resolve, reject) => {
    onAbort = () => reject(timeoutError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function isReadOnlyEndpoint(spec) {
  return spec?.readOnly === true && typeof spec.name === 'string' && spec.name.length > 0;
}

export function createSessionReadCache() {
  const entries = new Map();

  function clear() {
    entries.clear();
  }

  function wrapClient(client, { getMallId, onUpstreamCall, onCacheHit } = {}) {
    if (!client) return null;
    const hasExecute = typeof client.execute === 'function';
    const hasCall = typeof client.call === 'function';
    if (!hasExecute && !hasCall) return client;

    async function invokeUpstream(spec, params, ctx) {
      if (hasExecute) {
        return client.execute(spec, params, ctx);
      }
      const data = await client.call(spec, params, ctx);
      return { data, meta: null };
    }

    async function runRequest(spec, params, ctx) {
      throwIfAborted(ctx?.signal);
      if (!isReadOnlyEndpoint(spec)) {
        clear();
        onUpstreamCall?.();
        return invokeUpstream(spec, params, ctx);
      }

      const fallbackMallId = typeof getMallId === 'function' ? getMallId() : undefined;
      const key = buildCacheKey(spec, params, ctx, fallbackMallId);
      if (key === null) {
        onUpstreamCall?.();
        return invokeUpstream(spec, params, ctx);
      }

      const existing = entries.get(key);
      if (existing) {
        onCacheHit?.();
        const resolved = await waitWithSignal(existing.promise, ctx?.signal);
        throwIfAborted(ctx?.signal);
        const clonedMeta = resolved.meta ? cloneCachedValue(resolved.meta) : {};
        return {
          data: cloneCachedValue(resolved.data),
          meta: {
            ...clonedMeta,
            cache_hit: true,
            ...(ctx?.correlation_id ? { correlation_id: ctx.correlation_id } : {}),
          },
        };
      }

      onUpstreamCall?.();
      const entry = { promise: null };
      const tracked = (async () => {
        try {
          return await invokeUpstream(spec, params, ctx);
        } catch (err) {
          if (entries.get(key) === entry) entries.delete(key);
          throw err;
        }
      })();
      tracked.catch(() => {});
      entry.promise = tracked;
      entries.set(key, entry);

      const resolved = await tracked;
      return {
        data: cloneCachedValue(resolved.data),
        meta: resolved.meta ? cloneCachedValue(resolved.meta) : resolved.meta,
      };
    }

    return {
      ...(hasCall ? {
        call: async (spec, params = {}, ctx = {}) => {
          const res = await runRequest(spec, params, ctx);
          return res.data;
        },
      } : {}),
      ...(hasExecute ? {
        execute: (spec, params = {}, ctx = {}) => runRequest(spec, params, ctx),
      } : {}),
      ...(typeof client.send === 'function' ? {
        send: (spec, params = {}, ctx = {}) => client.send(spec, params, ctx),
      } : {}),
    };
  }

  return Object.freeze({
    clear,
    wrapClient,
    get size() { return entries.size; },
  });
}
