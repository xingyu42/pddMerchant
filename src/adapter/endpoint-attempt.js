import { createCollector } from './xhr-collector.js';
import { PddCliError, ExitCodes } from '../infra/errors.js';
import { TIMEOUTS } from '../infra/timeouts.js';
import { throwIfAborted, remainingMs, timeoutError } from '../infra/abort.js';
import { getLogger } from '../infra/logger.js';

const noopAsync = async () => {};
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

async function awaitWithSignal(promise, signal, timeoutMs = Infinity) {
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

/**
 * Navigate a page to `navUrl` with remaining-budget clamping, AbortSignal
 * propagation, and unified `E_NETWORK` wrapping.
 *
 * @param {object} page - Playwright page
 * @param {string|undefined} navUrl - Target navigation URL
 * @param {object} meta - Endpoint spec (name, nav, navTimeout)
 * @param {object} ctx - Execution context (signal, deadlineAt, clock)
 * @param {object} [options]
 * @param {boolean} [options.skipIfSameOrigin=false] - Skip goto when page origin matches navUrl
 * @returns {Promise<boolean>} Whether navigation was executed
 */
export async function navigatePageWithBudget(page, navUrl, meta, ctx = {}, { skipIfSameOrigin = false } = {}) {
  if (!navUrl) return false;
  throwIfAborted(ctx?.signal);
  const remaining = remainingMs(ctx);
  if (remaining === 0) throw timeoutError();

  const endpoint = meta?.name ?? 'endpoint';
  const targetOrigin = skipIfSameOrigin ? parseOrigin(navUrl) : null;
  if (skipIfSameOrigin) {
    if (isSameOrigin(page, navUrl)) return false;
    const inFlight = targetOrigin && page && typeof page === 'object'
      ? inFlightOriginNavigations.get(page)
      : null;
    if (inFlight && inFlight.origin === targetOrigin) {
      try {
        await awaitWithSignal(inFlight.promise, ctx?.signal, remaining);
        return false;
      } catch (err) {
        rethrowOrWrapNavigationError(err, endpoint, navUrl, ctx);
      }
    }
  }

  const timeout = Math.min(meta?.navTimeout ?? TIMEOUTS.QUICK_NAV, remaining);
  const gotoOptions = { waitUntil: meta?.nav?.waitUntil ?? 'domcontentloaded', timeout };
  try {
    const navigation = startOriginNavigation(page, navUrl, gotoOptions, targetOrigin);
    await awaitWithSignal(navigation, ctx?.signal);
    return true;
  } catch (err) {
    rethrowOrWrapNavigationError(err, endpoint, navUrl, ctx);
  }
}

async function runTrigger(meta, page, params, ctx, log) {
  if (typeof meta.trigger !== 'function') return;
  try {
    await meta.trigger(page, params, ctx);
  } catch (err) {
    if (meta.requiredTrigger) {
      throw new PddCliError({
        code: 'E_GENERAL',
        message: `${meta.name}: required trigger failed: ${err?.message}`,
        exitCode: ExitCodes.GENERAL,
      });
    }
    log.debug({ endpoint: meta.name, err: err?.message }, 'trigger failed, relying on auto-load XHR');
  }
}

async function waitForReadyElement(page, meta, ctx, log) {
  if (!meta.nav?.readyEl) return;
  const readyBudget = remainingMs(ctx);
  if (readyBudget === 0) throw timeoutError();
  try {
    await page.waitForSelector(meta.nav.readyEl, {
      timeout: Math.min(TIMEOUTS.ELEMENT_READY, readyBudget),
    });
  } catch {
    throwIfAborted(ctx.signal);
    if (remainingMs(ctx) === 0) throw timeoutError();
    log.debug({ endpoint: meta.name, readyEl: meta.nav.readyEl }, 'readyEl not found, continuing');
  }
}

/**
 * Shared lifecycle for a single fetch/legacy endpoint attempt.
 *
 * @param {object} options
 * @param {object} options.meta - Endpoint spec
 * @param {object} [options.params={}] - Request params
 * @param {object} [options.ctx={}] - Execution context (page, log, navUrl, pageSession, signal, deadlineAt)
 * @param {object} [options.transport={}] - Grouped transport hooks ({ prepare, cleanup, trigger })
 * @returns {Promise<Response>} First XHR response matching urlPattern
 */
export async function executeAttempt({
  meta,
  params = {},
  ctx = {},
  transport = {},
}) {
  const page = ctx.page;
  const log = ctx.log ?? getLogger();
  const navUrl = ctx.navUrl;
  const pageSession = ctx.pageSession ?? null;
  const prepareTransport = transport.prepare ?? noopAsync;
  const cleanupTransport = transport.cleanup ?? noopAsync;
  const triggerRunner = transport.trigger ?? runTrigger;

  throwIfAborted(ctx.signal);

  const remaining = remainingMs(ctx);
  if (remaining === 0) throw timeoutError();
  const collectorTimeout = Math.min(meta.collectorTimeout ?? TIMEOUTS.XHR_COLLECTOR, remaining);

  const usesSelectedPage = Boolean(
    navUrl
    && typeof pageSession?.selectPage === 'function'
    && typeof pageSession?.recordNavigation === 'function',
  );
  const attemptPage = usesSelectedPage ? await pageSession.selectPage(page, navUrl) : page;

  let collector = null;
  try {
    await prepareTransport(attemptPage, meta, params, ctx);
    collector = createCollector(attemptPage, {
      pattern: meta.urlPattern,
      timeout: collectorTimeout,
      signal: ctx.signal,
    });
    if (await navigatePageWithBudget(attemptPage, navUrl, meta, ctx)) {
      if (usesSelectedPage) pageSession.recordNavigation(attemptPage, navUrl);
    }
    if (typeof meta.trigger === 'function' || typeof transport.trigger === 'function') {
      await waitForReadyElement(attemptPage, meta, ctx, log);
    }
    await triggerRunner(meta, attemptPage, params, ctx, log);
    const responses = await collector.waitFor();
    return responses[0];
  } catch (err) {
    collector?.dispose();
    rethrowOrWrapNavigationError(err, meta?.name ?? 'endpoint', navUrl, ctx);
  } finally {
    await cleanupTransport(attemptPage, meta).catch((err) => {
      log.debug({ err: err?.message, endpoint: meta?.name }, 'endpoint-attempt: cleanupTransport failed');
    });
  }
}
