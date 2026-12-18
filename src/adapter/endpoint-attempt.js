import { PddCliError, ExitCodes } from '../infra/errors.js';
import { TIMEOUTS } from '../infra/timeouts.js';
import { throwIfAborted, remainingMs, timeoutError } from '../infra/abort.js';

const inFlightOriginNavigations = new WeakMap();

function parseOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function isSameOrigin(page, navUrl) {
  try {
    const currentUrl = typeof page.url === 'function' ? page.url() : page.url;
    return new URL(currentUrl).origin === new URL(navUrl).origin;
  } catch {
    return false;
  }
}

export async function raceWithAbort(promise, { signal, timeoutMs = Infinity } = {}) {
  throwIfAborted(signal);
  const hasTimeout = Number.isFinite(timeoutMs);
  if (hasTimeout && timeoutMs <= 0) throw timeoutError();
  if (!signal && !hasTimeout) return promise;

  let timeoutId;
  let onAbort;
  const aborted = new Promise((_, reject) => {
    if (signal) {
      onAbort = () => reject(timeoutError());
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (hasTimeout) {
      timeoutId = setTimeout(() => reject(timeoutError()), timeoutMs);
    }
  });
  promise.catch(() => {});
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function startOriginNavigation(page, navUrl, gotoOptions, targetOrigin) {
  const trackOrigin = Boolean(targetOrigin && page && typeof page === 'object');
  const entry = trackOrigin ? { origin: targetOrigin, promise: null } : null;
  const promise = (async () => {
    try {
      await page.goto(navUrl, gotoOptions);
    } finally {
      if (entry && inFlightOriginNavigations.get(page) === entry) {
        inFlightOriginNavigations.delete(page);
      }
    }
  })();
  promise.catch(() => {});
  if (entry) {
    entry.promise = promise;
    inFlightOriginNavigations.set(page, entry);
  }
  return promise;
}

function rethrowOrWrapNavigationError(err, endpoint, navUrl, ctx) {
  if (err instanceof PddCliError) throw err;
  throwIfAborted(ctx?.signal);
  if (remainingMs(ctx) === 0) throw timeoutError();
  throw new PddCliError({
    code: 'E_NETWORK',
    message: `${endpoint}: navigation failed: ${err?.message}`,
    hint: '检查网络连通性或登录态',
    detail: { url: navUrl },
    exitCode: ExitCodes.NETWORK,
  });
}

export async function navigatePageWithBudget(page, navUrl, meta, ctx = {}, { skipIfSameOrigin = false } = {}) {
  if (!navUrl) return false;
  throwIfAborted(ctx?.signal);
  const remaining = remainingMs(ctx);
  if (remaining === 0) throw timeoutError();

  const endpoint = meta?.name ?? 'endpoint';
  const targetOrigin = skipIfSameOrigin ? parseOrigin(navUrl) : null;
  if (skipIfSameOrigin) {
    const inFlight = targetOrigin && page && typeof page === 'object'
      ? inFlightOriginNavigations.get(page)
      : null;
    if (inFlight && inFlight.origin === targetOrigin) {
      try {
        await raceWithAbort(inFlight.promise, { signal: ctx?.signal, timeoutMs: remaining });
        return false;
      } catch (err) {
        rethrowOrWrapNavigationError(err, endpoint, navUrl, ctx);
      }
    }
    if (isSameOrigin(page, navUrl)) return false;
  }

  const timeout = Math.min(meta?.navTimeout ?? TIMEOUTS.QUICK_NAV, remaining);
  const gotoOptions = { waitUntil: meta?.nav?.waitUntil ?? 'domcontentloaded', timeout };
  try {
    const navigation = startOriginNavigation(page, navUrl, gotoOptions, targetOrigin);
    await raceWithAbort(navigation, { signal: ctx?.signal });
    return true;
  } catch (err) {
    rethrowOrWrapNavigationError(err, endpoint, navUrl, ctx);
  }
}
