import { raceWithAbort } from '../adapter/endpoint-attempt.js';
import { throwIfAborted } from '../infra/abort.js';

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

function isReadOnlyEndpoint(spec) {
  return spec?.readOnly === true && typeof spec.name === 'string' && spec.name.length > 0;
}

async function invokeUpstream(client, hasExecute, spec, params, ctx) {
  if (hasExecute) {
    return client.execute(spec, params, ctx);
  }
  const data = await client.call(spec, params, ctx);
  return { data, meta: null };
}

function buildCachedResponse(resolved, { includeMeta, cacheHit, correlationId }) {
  const data = cloneCachedValue(resolved.data);
  if (!includeMeta) return { data };
  if (cacheHit) {
    const clonedMeta = resolved.meta ? cloneCachedValue(resolved.meta) : {};
    return {
      data,
      meta: {
        ...clonedMeta,
        cache_hit: true,
        ...(correlationId ? { correlation_id: correlationId } : {}),
      },
    };
  }
  return {
    data,
    meta: resolved.meta ? cloneCachedValue(resolved.meta) : resolved.meta,
  };
}

async function awaitCachedEntry(existing, signal) {
  let resolved;
  if (existing.settled) {
    throwIfAborted(signal);
    resolved = await existing.promise;
  } else {
    resolved = await raceWithAbort(existing.promise, { signal });
  }
  throwIfAborted(signal);
  return resolved;
}

async function runCachedRequest({
  entries,
  client,
  hasExecute,
  getMallId,
  onUpstreamCall,
  onCacheHit,
  spec,
  params,
  ctx,
  includeMeta,
}) {
  throwIfAborted(ctx?.signal);
  if (!isReadOnlyEndpoint(spec)) {
    entries.clear();
    onUpstreamCall?.();
    return invokeUpstream(client, hasExecute, spec, params, ctx);
  }

  const fallbackMallId = typeof getMallId === 'function' ? getMallId() : undefined;
  const key = buildCacheKey(spec, params, ctx, fallbackMallId);
  if (key === null) {
    onUpstreamCall?.();
    return invokeUpstream(client, hasExecute, spec, params, ctx);
  }

  const existing = entries.get(key);
  if (existing) {
    onCacheHit?.();
    const resolved = await awaitCachedEntry(existing, ctx?.signal);
    return buildCachedResponse(resolved, {
      includeMeta,
      cacheHit: true,
      correlationId: ctx?.correlation_id,
    });
  }

  onUpstreamCall?.();
  const entry = { promise: null, settled: false };
  const tracked = (async () => {
    try {
      return await invokeUpstream(client, hasExecute, spec, params, ctx);
    } catch (err) {
      if (entries.get(key) === entry) entries.delete(key);
      throw err;
    } finally {
      entry.settled = true;
    }
  })();
  tracked.catch(() => {});
  entry.promise = tracked;
  entries.set(key, entry);

  const resolved = await tracked;
  return buildCachedResponse(resolved, { includeMeta, cacheHit: false });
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

    const run = (spec, params, ctx, includeMeta) => runCachedRequest({
      entries,
      client,
      hasExecute,
      getMallId,
      onUpstreamCall,
      onCacheHit,
      spec,
      params,
      ctx,
      includeMeta,
    });

    return {
      ...(hasCall ? {
        call: async (spec, params = {}, ctx = {}) => {
          const res = await run(spec, params, ctx, false);
          return res.data;
        },
      } : {}),
      ...(hasExecute ? {
        execute: (spec, params = {}, ctx = {}) => run(spec, params, ctx, true),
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
