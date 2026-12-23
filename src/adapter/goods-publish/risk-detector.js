import { loginRedirectDetected } from '../../infra/errors.js';

const MAX_MATCHES_PER_SELECTOR = 20;
const MAX_TAG_LENGTH = 32;
const MAX_CLASS_LENGTH = 120;
const MAX_ROLE_LENGTH = 48;

const NOTICE_BAR_RE = /notice[-_]?bar/i;
const MODAL_SEMANTIC_RE = /(?:modal|dialog|overlay|popup|mask)/i;
const MODAL_ROLES = new Set(['dialog', 'alertdialog']);

const CAPTCHA_SELECTORS = [
  'img[src*="captcha"]',
  'div[class*="slider"]',
  'div[class*="captcha"]',
  'div[class*="verify"]',
  '#captcha',
  '.J_MIDDLEWARE_FRAME_WIDGET',
];

const RISK_TERMS = ['risk', 'restrict', 'punish'];
const MODAL_CONTAINERS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  '[class*="modal" i]',
  '[class*="dialog" i]',
  '[class*="overlay" i]',
  '[class*="popup" i]',
  '[class*="mask" i]',
];

// Require modal/dialog/overlay semantics so non-modal notice bars on /home/
// (e.g. punish-notice-bar_wrapper__*) do not trigger false risk-modal hits.
const RISK_MODAL_SELECTORS = RISK_TERMS.map((term) => (
  MODAL_CONTAINERS.flatMap((container) => [
    `${container}[class*="${term}" i]`,
    `${container} [class*="${term}" i]`,
  ]).join(', ')
));

const LOGIN_PATTERNS = [
  '/login',
  '/passport',
  'login.pinduoduo.com',
];

function readElementMeta(el) {
  const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase().slice(0, 32) : '';
  const rawClass = typeof el.className === 'string'
    ? el.className
    : (typeof el.getAttribute === 'function' ? el.getAttribute('class') || '' : '');
  const className = String(rawClass).replace(/\s+/g, ' ').trim().slice(0, 120);
  const role = typeof el.getAttribute === 'function'
    ? String(el.getAttribute('role') || '').trim().slice(0, 48)
    : '';
  const ariaModal = typeof el.getAttribute === 'function' && el.getAttribute('aria-modal') === 'true';
  const rect = typeof el.getBoundingClientRect === 'function'
    ? el.getBoundingClientRect()
    : { width: 0, height: 0 };
  const width = Number.isFinite(rect?.width) ? Math.round(rect.width) : 0;
  const height = Number.isFinite(rect?.height) ? Math.round(rect.height) : 0;

  let hasModalAncestor = false;
  let ancestorIsNoticeBar = false;
  if (typeof el.closest === 'function') {
    hasModalAncestor = Boolean(
      el.closest('[role="dialog"], [role="alertdialog"], [aria-modal="true"], [class*="modal" i], [class*="dialog" i], [class*="overlay" i], [class*="popup" i], [class*="mask" i]'),
    );
    ancestorIsNoticeBar = Boolean(
      el.closest('[class*="notice-bar" i], [class*="notice_bar" i], [class*="noticebar" i]'),
    );
  }

  return {
    tag,
    className,
    role,
    width,
    height,
    ariaModal,
    hasModalAncestor,
    ancestorIsNoticeBar,
  };
}

function sanitizeMatch(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tag = typeof raw.tag === 'string' ? raw.tag.trim().toLowerCase().slice(0, MAX_TAG_LENGTH) : '';
  const className = typeof raw.className === 'string'
    ? raw.className.replace(/\s+/g, ' ').trim().slice(0, MAX_CLASS_LENGTH)
    : '';
  const role = typeof raw.role === 'string' ? raw.role.trim().slice(0, MAX_ROLE_LENGTH) : '';
  const width = Number.isFinite(raw.width) ? Math.max(0, Math.round(raw.width)) : 0;
  const height = Number.isFinite(raw.height) ? Math.max(0, Math.round(raw.height)) : 0;
  return { tag, className, role, width, height };
}

function isRiskModalElement(rawMeta) {
  if (!rawMeta) return true;
  const role = typeof rawMeta.role === 'string' ? rawMeta.role.trim().toLowerCase() : '';
  const isExplicitDialog = MODAL_ROLES.has(role) || rawMeta.ariaModal === true;
  const isNoticeBar = rawMeta.ancestorIsNoticeBar === true || NOTICE_BAR_RE.test(rawMeta.className || '');
  if (isNoticeBar && !isExplicitDialog) return false;
  const hasModalClass = MODAL_SEMANTIC_RE.test(rawMeta.className || '');
  return isExplicitDialog || rawMeta.hasModalAncestor === true || hasModalClass;
}

async function getCandidateLocators(locator) {
  if (!locator) return [];
  if (typeof locator.count === 'function' && typeof locator.nth === 'function') {
    const total = await locator.count();
    if (!Number.isFinite(total) || total <= 0) return [];
    const limit = Math.min(Math.floor(total), MAX_MATCHES_PER_SELECTOR);
    const items = [];
    for (let i = 0; i < limit; i += 1) {
      items.push(locator.nth(i));
    }
    return items;
  }
  if (typeof locator.first === 'function') {
    const first = locator.first();
    return first ? [first] : [];
  }
  return [];
}

async function findVisibleMatch(page, selector, { requireModalSemantics = false } = {}) {
  const locator = page.locator(selector);
  const candidates = await getCandidateLocators(locator);
  for (const candidate of candidates) {
    if (typeof candidate?.isVisible !== 'function') continue;
    const visible = await candidate.isVisible();
    if (!visible) continue;

    let rawMeta = null;
    if (typeof candidate.evaluate === 'function') {
      try {
        rawMeta = await candidate.evaluate(readElementMeta);
      } catch {
        rawMeta = null;
      }
    }
    if (requireModalSemantics && !isRiskModalElement(rawMeta)) continue;

    return { matched: true, match: sanitizeMatch(rawMeta) };
  }
  return { matched: false, match: null };
}

export function detectLoginRedirect(page, options = {}) {
  const phase = options.phase || 'unknown';
  if (!page || typeof page.url !== 'function') {
    return { detected: false, type: null, phase, url: '', selectors: [] };
  }
  const rawUrl = page.url();
  const currentUrl = typeof rawUrl === 'string' ? rawUrl : '';

  if (LOGIN_PATTERNS.some((pattern) => currentUrl.includes(pattern))) {
    return { detected: true, type: 'login-redirect', phase, url: currentUrl, selectors: [] };
  }
  return { detected: false, type: null, phase, url: currentUrl, selectors: [] };
}

export async function assertNoLoginRedirect(page, options = {}) {
  const signal = detectLoginRedirect(page, options);
  if (signal.detected) throw loginRedirectDetected(signal);
}

export async function detectPageRisk(page, options = {}) {
  const loginSignal = detectLoginRedirect(page, options);
  if (loginSignal.detected) return loginSignal;
  if (!page || typeof page.url !== 'function') return loginSignal;
  const { phase, url: currentUrl } = loginSignal;

  for (const sel of CAPTCHA_SELECTORS) {
    try {
      const hit = await findVisibleMatch(page, sel);
      if (hit.matched) {
        return {
          detected: true,
          type: sel.includes('slider') ? 'slider' : 'captcha',
          phase,
          url: currentUrl,
          selectors: [sel],
          ...(hit.match ? { match: hit.match } : {}),
        };
      }
    } catch { /* element not found, continue */ }
  }

  for (const sel of RISK_MODAL_SELECTORS) {
    try {
      const hit = await findVisibleMatch(page, sel, { requireModalSemantics: true });
      if (hit.matched) {
        return {
          detected: true,
          type: 'risk-modal',
          phase,
          url: currentUrl,
          selectors: [sel],
          ...(hit.match ? { match: hit.match } : {}),
        };
      }
    } catch { /* continue */ }
  }

  return { detected: false, type: null, phase, url: currentUrl, selectors: [] };
}
