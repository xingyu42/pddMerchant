import { PddCliError, ExitCodes } from '../infra/errors.js';

const VALID_MODES = new Set(['live', 'fixture']);
const VALID_SOURCE_BROWSER_MODES = new Set(['inherit', 'headed']);

function parsePositiveSafeInt(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function parseNonNegativeDelay(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function nonEmptyEnvString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function resolveRuntimeMode(sourceEnv, mode) {
  if (mode === undefined) {
    return sourceEnv.PDD_TEST_ADAPTER === 'fixture' ? 'fixture' : 'live';
  }
  if (typeof mode !== 'string' || !VALID_MODES.has(mode)) {
    throw new PddCliError({
      code: 'E_CONFIG_INVALID',
      message: `Unsupported runtime mode: ${String(mode)}`,
      detail: { source: 'runtime', reason: 'invalid_mode', mode: mode ?? null },
      exitCode: ExitCodes.GENERAL,
    });
  }
  return mode;
}

function resolveSourceBrowserMode(sourceEnv) {
  const raw = sourceEnv.PDD_SOURCE_BROWSER_MODE;
  if (raw === undefined || raw === '') return 'inherit';
  if (typeof raw !== 'string' || !VALID_SOURCE_BROWSER_MODES.has(raw)) {
    throw new PddCliError({
      code: 'E_CONFIG_INVALID',
      message: `Unsupported PDD_SOURCE_BROWSER_MODE: ${String(raw)}`,
      detail: {
        source: 'runtime',
        reason: 'invalid_source_browser_mode',
        value: raw ?? null,
      },
      exitCode: ExitCodes.GENERAL,
    });
  }
  return raw;
}

function collectPrefixedEnv(sourceEnv) {
  const testEntries = {};
  const sourceProxyEntries = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (key.startsWith('PDD_TEST_')) {
      testEntries[key] = String(value);
    } else if (
      key.startsWith('PDD_SOURCE_PROXY_')
      || key === 'PDD_QINGGUO_AUTH_KEY'
      || key === 'PDD_QINGGUO_AREA'
    ) {
      sourceProxyEntries[key] = String(value);
    }
  }
  return { testEntries, sourceProxyEntries };
}

/**
 * Resolve runtime mode and parse/freeze all whitelisted runtime, adapter and test env vars
 * strictly at the composition root boundary.
 */
export function parseRuntimeEnv(env = process.env, { mode } = {}) {
  const sourceEnv = env && typeof env === 'object' ? env : {};
  const resolvedMode = resolveRuntimeMode(sourceEnv, mode);
  const sourceBrowserMode = resolveSourceBrowserMode(sourceEnv);
  const isFixture = resolvedMode === 'fixture';
  const { testEntries, sourceProxyEntries } = collectPrefixedEnv(sourceEnv);

  return Object.freeze({
    mode: resolvedMode,
    sourceBrowserMode,
    fixtureDir: isFixture ? nonEmptyEnvString(sourceEnv.PDD_TEST_FIXTURE_DIR) : undefined,
    authInvalid: isFixture && sourceEnv.PDD_TEST_AUTH_INVALID === '1',
    authIndeterminate: isFixture && sourceEnv.PDD_TEST_AUTH_INDETERMINATE === '1',
    consumerAuthInvalid: isFixture && sourceEnv.PDD_TEST_CONSUMER_AUTH_INVALID === '1',
    passwordLogin: isFixture ? (sourceEnv.PDD_TEST_PASSWORD_LOGIN ?? 'success') : null,
    passwordLoginTrace: isFixture ? nonEmptyEnvString(sourceEnv.PDD_TEST_PASSWORD_LOGIN_TRACE) : undefined,
    passwordLoginDelayMs: isFixture ? parseNonNegativeDelay(sourceEnv.PDD_TEST_PASSWORD_LOGIN_DELAY_MS) : 0,
    daemonLeaseTtlMs: isFixture ? parsePositiveSafeInt(sourceEnv.PDD_TEST_DAEMON_LEASE_TTL_MS) : null,
    daemonHeartbeatMs: isFixture ? parsePositiveSafeInt(sourceEnv.PDD_TEST_DAEMON_HEARTBEAT_MS) : null,
    patrolIntervalMs: isFixture ? parsePositiveSafeInt(sourceEnv.PDD_TEST_PATROL_INTERVAL_MS) : null,
    debugRaw: sourceEnv.PDD_DEBUG_RAW === '1',
    scrapeSimulate: sourceEnv.PDD_SCRAPE_SIMULATE !== '0',
    imageTransform: sourceEnv.PDD_IMAGE_TRANSFORM === '1',
    sourceProxyEnv: Object.freeze(sourceProxyEntries),
    testEnv: Object.freeze(isFixture ? testEntries : {}),
  });
}
