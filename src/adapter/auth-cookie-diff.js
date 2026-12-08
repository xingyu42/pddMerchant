import { boundMerchantMallId } from '../infra/auth-task.js';
import {
  MERCHANT_AUTH_URLS,
  isPersistentCookie,
  matchesUrlCookie,
} from './merchant-auth-probe.js';

const AUTH_TARGETS = Object.freeze(MERCHANT_AUTH_URLS.map((url) => new URL(url)));
const EXPIRES_CHANGE_THRESHOLD_SECONDS = 3600;

function cookieKey(cookie) {
  return `${cookie.domain.toLowerCase()}\0${cookie.path ?? '/'}\0${String(cookie.name ?? '')}`;
}

function collectAuthScopedCookies(state, now) {
  const cookies = new Map();
  let hasDuplicateKey = false;
  for (const cookie of Array.isArray(state?.cookies) ? state.cookies : []) {
    if (!AUTH_TARGETS.some((target) => matchesUrlCookie(cookie, target, now))) continue;
    const key = cookieKey(cookie);
    if (cookies.has(key)) {
      hasDuplicateKey = true;
      continue;
    }
    cookies.set(key, cookie);
  }
  return { cookies, hasDuplicateKey };
}

function hasCookieMaterialChange(base, current) {
  if (base.value !== current.value) return true;
  if ((base.partitionKey ?? null) !== (current.partitionKey ?? null)) return true;
  const basePersistent = isPersistentCookie(base);
  const currentPersistent = isPersistentCookie(current);
  if (basePersistent !== currentPersistent) return true;
  return basePersistent && Math.abs(base.expires - current.expires) >= EXPIRES_CHANGE_THRESHOLD_SECONDS;
}

/** Determine whether auth-scoped cookies materially changed or the baseline still needs first-bind persistence. */
export function hasAuthScopedCookieChange(baselineState, currentState, { now = Date.now() } = {}) {
  if (!boundMerchantMallId(baselineState)) return true;
  const baseline = collectAuthScopedCookies(baselineState, now);
  const current = collectAuthScopedCookies(currentState, now);
  if (baseline.hasDuplicateKey || current.hasDuplicateKey) return true;
  if (baseline.cookies.size !== current.cookies.size) return true;
  for (const [key, baseCookie] of baseline.cookies) {
    if (!current.cookies.has(key)) return true;
    if (hasCookieMaterialChange(baseCookie, current.cookies.get(key))) return true;
  }
  return false;
}
