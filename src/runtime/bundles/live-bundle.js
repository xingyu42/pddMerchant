import { createLiveBrowserRuntime } from '../../adapter/browser.js';
import { createLiveMallPort } from '../../adapter/mall-port.js';
import { createLiveAuthPort } from '../../adapter/auth-port.js';
import { createLiveDaemonProcessPort } from '../../adapter/daemon-process.js';
import { createLiveEndpointTransport } from '../../adapter/endpoint-client.js';
import { attemptPasswordLogin } from '../../adapter/password-login.js';
import { createLiveInteractiveLogin } from '../../adapter/interactive-login.js';
import { ExitCodes, PddCliError } from '../../infra/errors.js';
import { createLazyAsyncPort } from './lazy-port.js';

function assertSourceCacheTtlMs(ttlMs) {
  if (ttlMs === undefined) return;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new PddCliError({
      code: 'E_CONFIG_INVALID',
      message: 'sourceCacheTtlMs 必须为正整数毫秒',
      detail: { field: 'sourceCacheTtlMs' },
      exitCode: ExitCodes.GENERAL,
    });
  }
}

function assertWriteRateTokensPerMinute(tokensPerMinute, mode) {
  if (mode === 'fixture') return;
  if (!Number.isInteger(tokensPerMinute) || tokensPerMinute <= 0) {
    throw new TypeError('tokensPerMinute must be a positive integer');
  }
}

export async function createLiveBundle({ seal, clock, env, overrides = {}, includeConsole = false } = {}) {
  const browser = overrides.browser ?? createLiveBrowserRuntime();
  const mall = overrides.mall ?? createLiveMallPort();
  const auth = overrides.auth ?? createLiveAuthPort({ seal, now: clock.now });
  const { PDD_TEST_ADAPTER: _ignoredAdapter, ...daemonEnv } = env ?? process.env;
  const daemonProcess = overrides.daemonProcess ?? createLiveDaemonProcessPort({ env: daemonEnv });
  const endpointTransport = overrides.endpointTransport ?? createLiveEndpointTransport();
  const passwordLogin = overrides.passwordLogin ?? attemptPasswordLogin;
  const interactiveLogin = overrides.interactiveLogin ?? createLiveInteractiveLogin({
    browserPort: browser,
    authPort: auth,
    seal,
    clock,
  });
  let consoleLoginDriver = null;
  if (includeConsole) {
    if (overrides.consoleLoginDriver) {
      consoleLoginDriver = overrides.consoleLoginDriver;
    } else {
      const { createLiveConsoleLoginDriver } = await import('../../adapter/console-login-driver.js');
      consoleLoginDriver = createLiveConsoleLoginDriver({
        browserRuntime: browser,
        authPort: auth,
        seal,
        clock,
      });
    }
  }

  function createGoodsPublishPort({ parsedEnv, runtimeConfig, browserPort, endpointPort, scrapeCooldown }) {
    assertSourceCacheTtlMs(runtimeConfig?.sourceCacheTtlMs);
    const writeRateTokensPerMinute = runtimeConfig?.writeRateTokensPerMinute ?? 20;
    assertWriteRateTokensPerMinute(writeRateTokensPerMinute, parsedEnv.mode);
    const sourceFetcher = createLazyAsyncPort(['prepare', 'prepareFromFile'], async () => {
      const [{ createSourceGoodsCache }, { createSourceProductFetcher }] = await Promise.all([
        import('../../services/goods-publish-source-cache.js'),
        import('../../services/goods-publish/source-product-fetcher.js'),
      ]);
      const sourceCache = createSourceGoodsCache({
        ...(runtimeConfig?.sourceCacheTtlMs !== undefined ? { ttlMs: runtimeConfig.sourceCacheTtlMs } : {}),
        now: clock.now,
      });
      return createSourceProductFetcher({
        sourceCache,
        scrapeCooldown,
        sourceProxyEnv: parsedEnv.sourceProxyEnv,
        scrapeSimulate: parsedEnv.scrapeSimulate,
        sourceBrowserMode: parsedEnv.sourceBrowserMode,
        browserPort,
        sleep: clock.sleep,
        now: clock.now,
      });
    });
    const categoryResolver = createLazyAsyncPort(['resolve'], async () => {
      const { createCategoryResolver } = await import('../../adapter/goods-publish/category-resolver.js');
      return createCategoryResolver({
        apiBase: runtimeConfig?.categoryApiBase,
        sleep: clock.sleep,
        now: clock.now,
      });
    });
    const draftEditor = createLazyAsyncPort(['openDraft', 'populateAndSaveDraft', 'submitDraft'], async () => {
      const [
        { createLiveMerchantDraftEditor },
        { convergeDynamicProperties },
        { prepareEditPayload, verifyDraftDetail },
      ] = await Promise.all([
        import('../../adapter/goods-publish/merchant-draft-editor.js'),
        import('../../services/goods-publish/draft-planner.js'),
        import('../../services/goods-publish/draft-guard.js'),
      ]);
      return createLiveMerchantDraftEditor({
        endpoint: endpointPort,
        writeRateTokensPerMinute,
        mode: parsedEnv.mode,
        clock,
        convergeDynamic: convergeDynamicProperties,
        preparePayload: prepareEditPayload,
        verifyDetail: verifyDraftDetail,
      });
    });
    return Object.freeze({ sourceFetcher, categoryResolver, draftEditor });
  }

  return Object.freeze({
    mode: 'live',
    browser,
    mall,
    auth,
    daemonProcess,
    endpointTransport,
    passwordLogin,
    interactiveLogin,
    consoleLoginDriver,
    createGoodsPublishPort,
    consoleExtraRoutes: Object.freeze([]),
    fixture: null,
  });
}
