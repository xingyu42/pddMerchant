import { evaluateInMainWorld } from './browser.js';
import { raceWithAbort } from './endpoint-attempt.js';
import { validatePageApiMethod, validatePageApiPayload } from './endpoint-strategy-resolver.js';
import { runWebpackMainWorld } from './webpack-main-world.js';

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

export async function executePageApiRequest(
  page,
  { apiUrl, method = 'POST', payload, discovery },
  { signal, timeoutMs } = {},
) {
  const normalizedMethod = validatePageApiMethod(method);
  validatePageApiPayload(normalizedMethod, payload);
  const evaluation = evaluateInMainWorld(page, runWebpackMainWorld, {
    mode: 'page-api',
    url: apiUrl,
    method: normalizedMethod,
    body: payload,
    discovery: normalizeDiscovery(discovery),
  });
  const result = await raceWithAbort(evaluation, { signal, timeoutMs });
  return normalizePageApiResult(result);
}
