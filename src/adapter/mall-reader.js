import { PddCliError, ExitCodes } from '../infra/errors.js';
import { hasMallId, readActiveIdFromXhr } from './mall-xhr-probe.js';
import { evaluateInMainWorld } from './browser.js';
import { buildMallContext, resolveTargetPage } from './mall-context.js';
import { requireMallId } from './mall-id.js';
import { executePageApiRequest } from './page-api-client.js';

const USERINFO_API_URL = '/janus/api/userinfo';
const COMMON_MALL_INFO_API_URL = '/earth/api/mallInfo/commonMallInfo';
const DEFAULT_PAGE_API_TIMEOUT_MS = 10_000;

const MALL_LIST_PATHS = [
  ['__PRELOADED_STATE__', 'mall', 'mallList'],
  ['__PRELOADED_STATE__', 'user', 'mallList'],
  ['__PRELOADED_STATE__', 'account', 'mallList'],
  ['__INITIAL_STATE__', 'mall', 'mallList'],
  ['__INITIAL_STATE__', 'user', 'mallList'],
  ['__INITIAL_STATE__', 'account', 'mallList'],
];

const CURRENT_STATE_PATHS = [
  ['__mms', 'user', 'userInfo', '_userInfo', 'mall_id'],
  ['__mms', 'user', 'userInfo', '_userInfo', 'mall', 'mall_id'],
  ['__NEXT_DATA__', 'props', 'userInfo', 'mall_id'],
  ['__NEXT_DATA__', 'props', 'user', 'mallId'],
  ['__NEXT_DATA__', 'props', 'pageProps', 'coreData', 'extra', 'mallId'],
  ['__PRELOADED_STATE__', 'mall', 'currentMallId'],
  ['__PRELOADED_STATE__', 'mall', 'mallId'],
  ['__PRELOADED_STATE__', 'user', 'mallId'],
  ['__INITIAL_STATE__', 'mall', 'currentMallId'],
  ['__INITIAL_STATE__', 'mall', 'mallId'],
  ['__INITIAL_STATE__', 'user', 'mallId'],
  ['__INITIAL_STATE__', 'account', 'mallId'],
];

const CURRENT_NAME_PATHS = [
  ['__NEXT_DATA__', 'props', 'userInfo', 'mall_name'],
  ['__mms', 'user', 'userInfo', '_userInfo', 'mall', 'mall_name'],
  ['__PRELOADED_STATE__', 'mall', 'mallName'],
  ['__PRELOADED_STATE__', 'user', 'mallName'],
  ['__INITIAL_STATE__', 'mall', 'mallName'],
  ['__INITIAL_STATE__', 'user', 'mallName'],
];

const STORAGE_ACTIVE_ID_KEYS = [
  'mallId',
  'mall_id',
  'currentMallId',
  'selectedMallId',
];

const MALL_CONTEXT_HINT =
  '若 pdd doctor 显示已登录但店铺识别失败，请确认页面已加载商家后台（/janus/api/userinfo 或 /earth/api/mallInfo/commonMallInfo 可用），或使用 --mall <id> 手动指定';

function rethrowIfMallReadAborted(err, signal) {
  if (err?.code === 'E_ABORTED' || err?.name === 'AbortError' || signal?.aborted) throw err;
}

function toCleanMallId(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function toCleanMallName(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function projectUserinfoMall(raw) {
  if (!raw || raw.success !== true) return null;
  const data = raw.result;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const mall = data.mall && typeof data.mall === 'object' && !Array.isArray(data.mall)
    ? data.mall
    : null;
  const id = toCleanMallId(data.mall_id ?? mall?.mall_id ?? mall?.id);
  if (!id) return null;
  const name = toCleanMallName(mall?.mall_name ?? data.mall_name);
  return { id, name };
}

function projectCommonMallInfo(raw) {
  if (!raw || raw.success !== true) return null;
  const data = raw.result;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const id = toCleanMallId(data.mall_id ?? data.mallId);
  if (!id) return null;
  const name = toCleanMallName(data.mall_name ?? data.mallName);
  return { id, name };
}

async function callPageApiMall(page, request, { signal, timeoutMs }) {
  try {
    return await executePageApiRequest(page, request, { signal, timeoutMs });
  } catch (err) {
    rethrowIfMallReadAborted(err, signal);
    return { unavailable: true, reason: 'evaluate-failed' };
  }
}

async function readMallFromPageApi(page, opts = {}) {
  if (typeof page?.evaluate !== 'function') return null;
  const { signal, timeoutMs = DEFAULT_PAGE_API_TIMEOUT_MS, pageApiDiscovery } = opts;

  const primaryRes = await callPageApiMall(page, {
    apiUrl: USERINFO_API_URL,
    method: 'POST',
    payload: {},
    discovery: pageApiDiscovery,
  }, { signal, timeoutMs });

  if (primaryRes?.unavailable) return null;

  const primary = !primaryRes?.transportError ? projectUserinfoMall(primaryRes?.raw) : null;
  if (primary) return primary;

  const fallbackRes = await callPageApiMall(page, {
    apiUrl: COMMON_MALL_INFO_API_URL,
    method: 'GET',
    discovery: pageApiDiscovery,
  }, { signal, timeoutMs });

  return !fallbackRes?.unavailable && !fallbackRes?.transportError
    ? projectCommonMallInfo(fallbackRes?.raw)
    : null;
}

async function readFromState(page, paths) {
  try {
    return await evaluateInMainWorld(page, (ps) => {
      const g = globalThis;
      for (const path of ps) {
        let cur = g;
        let ok = true;
        for (const key of path) {
          if (cur == null) { ok = false; break; }
          cur = cur[key];
        }
        if (ok && cur != null) return cur;
      }
      return null;
    }, paths);
  } catch {
    return null;
  }
}

async function readActiveIdFromUrl(page) {
  try {
    const url = new URL(page.url());
    const id = url.searchParams.get('mall_id') || url.searchParams.get('mallId');
    return id || null;
  } catch {
    return null;
  }
}

async function readActiveIdFromCookie(page) {
  try {
    if (typeof page.context !== 'function') return null;
    const ctx = page.context();
    if (!ctx || typeof ctx.cookies !== 'function') return null;
    const cookies = await ctx.cookies();
    const hit = cookies.find((c) => c.name === 'mall_id' || c.name === 'mallId');
    return hit?.value || null;
  } catch {
    return null;
  }
}

async function readActiveIdFromStorage(page) {
  try {
    return await evaluateInMainWorld(page, (keys) => {
      for (const key of keys) {
        const localValue = globalThis.localStorage?.getItem?.(key);
        if (typeof localValue === 'string' && localValue.trim().length > 0) return localValue.trim();
        const sessionValue = globalThis.sessionStorage?.getItem?.(key);
        if (typeof sessionValue === 'string' && sessionValue.trim().length > 0) return sessionValue.trim();
      }
      return null;
    }, STORAGE_ACTIVE_ID_KEYS);
  } catch {
    return null;
  }
}

export async function detectLiveMallContext(target, opts = {}) {
  const page = resolveTargetPage(target);
  const { activeProbeReload = false } = opts;
  const activeNameFromState = await readFromState(page, CURRENT_NAME_PATHS);
  const mallListFromState = await readFromState(page, MALL_LIST_PATHS);

  const activeIdFromState = await readFromState(page, CURRENT_STATE_PATHS);
  const stateCtx = hasMallId(activeIdFromState)
    ? buildMallContext({
        activeId: activeIdFromState,
        activeName: activeNameFromState,
        malls: mallListFromState,
        source: 'state',
      })
    : null;
  if (stateCtx && stateCtx.activeName) {
    return stateCtx;
  }

  const fromPageApi = await readMallFromPageApi(page, opts);
  if (fromPageApi) {
    const activeName = fromPageApi.name || activeNameFromState || '';
    const malls = Array.isArray(mallListFromState) && mallListFromState.length > 0
      ? mallListFromState
      : [{ id: fromPageApi.id, name: activeName }];
    return buildMallContext({
      activeId: fromPageApi.id,
      activeName,
      malls,
      source: 'page-api',
    });
  }

  if (stateCtx) {
    return stateCtx;
  }

  const fallbackSources = [
    ['url', () => readActiveIdFromUrl(page)],
    ['cookie', () => readActiveIdFromCookie(page)],
    ['storage', () => readActiveIdFromStorage(page)],
  ];
  for (const [source, read] of fallbackSources) {
    const activeId = await read();
    if (hasMallId(activeId)) {
      return buildMallContext({ activeId, activeName: activeNameFromState, malls: mallListFromState, source });
    }
  }

  if (activeProbeReload && typeof page?.reload === 'function') {
    try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 }); } catch { /* best-effort */ }
  }
  const fromXhr = await readActiveIdFromXhr(page);
  if (hasMallId(fromXhr)) {
    return buildMallContext({ activeId: fromXhr, activeName: activeNameFromState, malls: mallListFromState, source: 'xhr' });
  }

  return buildMallContext({ activeId: null, activeName: activeNameFromState, malls: mallListFromState, source: null });
}

export async function currentLiveMall(target, opts = {}) {
  const ctx = await detectLiveMallContext(target, opts);
  if (!ctx.activeId) {
    throw new PddCliError({
      code: 'E_MALL_CONTEXT_MISSING',
      message: '无法从商家后台识别当前店铺',
      hint: MALL_CONTEXT_HINT,
      exitCode: ExitCodes.BUSINESS,
    });
  }
  return { id: ctx.activeId, name: ctx.activeName, source: ctx.source };
}

export async function listMalls(target, opts = {}) {
  const ctx = await detectLiveMallContext(target, opts);
  if (ctx.malls.length > 0) return ctx.malls;
  if (ctx.activeId) {
    return [{ id: ctx.activeId, name: ctx.activeName, is_current: true }];
  }
  throw new PddCliError({
    code: 'E_MALL_LIST_EMPTY',
    message: '未能获取店铺列表',
    hint: '确认已登录商家后台（可先执行 pdd doctor 检查登录状态）',
    exitCode: ExitCodes.GENERAL,
  });
}

const SINGLE_MALL_SWITCH_HINT =
  'PDD 商家网页版单会话仅绑定单个店铺，请通过多账号切换（--account <slug>、pdd accounts use <slug> 或 pdd login）';

export async function switchTo(target, mallId, { strict, signal, timeoutMs, pageApiDiscovery } = {}) {
  const page = resolveTargetPage(target);
  const validatedId = requireMallId(mallId, { strict });
  const readOpts = { signal, timeoutMs, pageApiDiscovery };

  const before = await currentLiveMall(page, readOpts).catch((err) => {
    rethrowIfMallReadAborted(err, signal);
    return null;
  });
  if (before && before.id === validatedId) return before;

  const message = before?.id
    ? `当前会话已绑定店铺 ${before.id}，无法在浏览器会话内切换到店铺 ${validatedId}`
    : '拼多多商家网页版不支持在当前会话内切换店铺（未找到店铺切换入口）';
  throw new PddCliError({
    code: 'E_MALL_SWITCH_NO_UI',
    message,
    hint: SINGLE_MALL_SWITCH_HINT,
    exitCode: ExitCodes.GENERAL,
  });
}

/** Create a Live MallPort backed by page-api and browser state detection. */
export function createLiveMallPort() {
  return Object.freeze({
    detectCurrentMall: (target, opts) => detectLiveMallContext(target, opts),
    listMalls: (target) => listMalls(target),
    switchMall: (target, mallId, opts) => switchTo(target, mallId, opts),
  });
}

export { buildMallContext };
