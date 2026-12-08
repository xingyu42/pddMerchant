import { FixtureStore } from '../../adapter/fixtures/core.js';
import { createFixtureBrowserRuntime } from '../../adapter/fixtures/browser.js';
import { createFixtureMallPort } from '../../adapter/fixtures/mall.js';
import {
  createFixtureAuthPort,
  createFixtureInteractiveLogin,
  verifyFixtureMerchantContext,
  mockPasswordLogin,
} from '../../adapter/fixtures/auth.js';
import { createFixtureDaemonProcessPort } from '../../adapter/fixtures/daemon.js';
import { createFixtureEndpointTransport, mockRunEndpoint } from '../../adapter/fixtures/endpoint.js';
import { createLazyAsyncPort } from './lazy-port.js';

function createFixtureHelpers({ parsedEnv, mall, clock, seal }) {
  return Object.freeze({
    verifyFixtureMerchantContext: (sessionOrContext, options = {}) => verifyFixtureMerchantContext(sessionOrContext, {
      getCurrentMall: () => mall.detectCurrentMall(),
      isInvalid: () => Boolean(parsedEnv?.authInvalid),
      isIndeterminate: () => Boolean(parsedEnv?.authIndeterminate),
      now: clock.now,
      ...options,
      seal: options.seal === undefined ? seal : options.seal,
    }),
  });
}

function createFixturePasswordLogin(parsedEnv) {
  return async function fixturePasswordLogin(page, _credential, task) {
    const result = await mockPasswordLogin(task, parsedEnv);
    if (result.outcome === 'success') {
      const context = typeof page?.context === 'function' ? page.context() : null;
      if (typeof context?.addCookies === 'function') {
        await context.addCookies([{ name: 'PDD_FIXTURE_RELOGIN', value: '1', domain: '.pinduoduo.com', path: '/' }]);
      }
      if (context && task?.expectedMallId != null) {
        context.fixtureMallId = task.expectedMallId;
      }
    }
    return result;
  };
}

function createFixtureCompleteRoute({ consoleLoginDriver, consoleRequestError, invalidTakeoverInput }) {
  return Object.freeze({
    method: 'POST',
    template: '/api/sessions/:id/fixture-complete',
    pattern: /^\/api\/sessions\/([^/]+)\/fixture-complete$/,
    run: async ({ id, body, consoleApp, runtime }) => {
      const app = consoleApp ?? runtime?.consoleApp;
      const session = app?.sessions?.get(id);
      if (!session || !['takeover', 'sms', 'qr'].includes(session.state)) {
        throw consoleRequestError(409, 'E_CONSOLE_SESSION_STATE', '登录状态已变化');
      }
      if (!['success', 'timeout'].includes(body?.outcome)) throw invalidTakeoverInput();
      const driver = runtime?.ports?.consoleLoginDriver ?? consoleLoginDriver;
      if (typeof driver?.completeSession !== 'function') {
        throw consoleRequestError(409, 'E_CONSOLE_SESSION_STATE', '登录状态已变化');
      }
      driver.completeSession(id, body.outcome);
      await app.sessions.awaitDone(id);
      return { ok: true };
    },
  });
}

async function createFixtureConsoleSurface({ auth, seal, clock, parsedEnv, overrides }) {
  const [
    { createFixtureConsoleLoginDriver },
    { invalidTakeoverInput },
    { consoleRequestError },
  ] = await Promise.all([
    import('../../adapter/console-login-fixture.js'),
    import('../../adapter/takeover.js'),
    import('../../services/console-runtime.js'),
  ]);
  const consoleLoginDriver = overrides.consoleLoginDriver ?? createFixtureConsoleLoginDriver({
    authPort: auth,
    seal,
    clock,
    parsedEnv,
  });
  const consoleExtraRoutes = overrides.consoleExtraRoutes ?? Object.freeze([
    createFixtureCompleteRoute({ consoleLoginDriver, consoleRequestError, invalidTakeoverInput }),
  ]);
  return { consoleLoginDriver, consoleExtraRoutes };
}

function wrapFixtureSourceFetcher(baseFetcher, { browserPort, sourceBrowserMode, resolveSourceSessionMode, throwIfAborted }) {
  return Object.freeze({
    async prepare(goodsUrl, prepareOpts) {
      const acquisition = await baseFetcher.prepare(goodsUrl, prepareOpts);
      return Object.freeze({
        goodsId: acquisition.goodsId,
        cacheHit: acquisition.cacheHit,
        get cached() {
          return acquisition.cached;
        },
        warnings: acquisition.warnings,
        clearCache: acquisition.clearCache,
        async fetch(fetchOpts = {}) {
          const effectiveMode = resolveSourceSessionMode(fetchOpts.sourceSessionMode, sourceBrowserMode);
          if (acquisition.cacheHit || fetchOpts.browserSession || effectiveMode !== 'inherit') {
            return acquisition.fetch(fetchOpts);
          }
          throwIfAborted(fetchOpts.signal);
          return browserPort.withSession(
            { ownerTag: 'fixture-source-fetch' },
            (session) => acquisition.fetch({ ...fetchOpts, browserSession: session }),
          );
        },
      });
    },
    prepareFromFile: (filePath, prepareOpts) => baseFetcher.prepareFromFile(filePath, prepareOpts),
  });
}

export async function createFixtureBundle({ seal, clock, parsedEnv, env, overrides = {}, includeConsole = false } = {}) {
  const fixtureStore = overrides.fixtureStore ?? new FixtureStore({
    fixtureDir: parsedEnv?.fixtureDir,
    env: parsedEnv?.testEnv,
  });
  const browser = overrides.browser ?? createFixtureBrowserRuntime();
  const mall = overrides.mall ?? createFixtureMallPort({ fixtureStore });
  const auth = overrides.auth ?? createFixtureAuthPort({
    seal,
    authInvalid: () => Boolean(parsedEnv?.authInvalid),
    authIndeterminate: () => Boolean(parsedEnv?.authIndeterminate),
    consumerAuthInvalid: () => Boolean(parsedEnv?.consumerAuthInvalid),
    getCurrentMall: () => mall.detectCurrentMall(),
    now: clock.now,
  });
  const daemonProcess = overrides.daemonProcess ?? createFixtureDaemonProcessPort({ env });
  const endpointTransport = overrides.endpointTransport ?? createFixtureEndpointTransport({
    fixtureStore,
    readEndpoint: mockRunEndpoint,
  });
  const passwordLogin = overrides.passwordLogin ?? createFixturePasswordLogin(parsedEnv);
  const interactiveLogin = overrides.interactiveLogin ?? createFixtureInteractiveLogin({
    auth,
    seal,
  });
  const { consoleLoginDriver, consoleExtraRoutes } = includeConsole
    ? await createFixtureConsoleSurface({ auth, seal, clock, parsedEnv, overrides })
    : { consoleLoginDriver: null, consoleExtraRoutes: Object.freeze([]) };

  function createGoodsPublishPort({ parsedEnv: envConfig, browserPort, endpointPort, scrapeCooldown }) {
    const sourceBrowserMode = envConfig?.sourceBrowserMode ?? parsedEnv?.sourceBrowserMode ?? 'inherit';
    const sourceFetcher = createLazyAsyncPort(['prepare', 'prepareFromFile'], async () => {
      const [
        { createFixtureObserveSourcePage, createNullSourceGoodsCache },
        { createSourceProductFetcher, resolveSourceSessionMode },
        { throwIfAborted },
      ] = await Promise.all([
        import('../../adapter/fixtures/goods-publish.js'),
        import('../../services/goods-publish/source-product-fetcher.js'),
        import('../../infra/abort.js'),
      ]);
      const baseFetcher = createSourceProductFetcher({
        sourceCache: createNullSourceGoodsCache(),
        scrapeCooldown,
        sourceProxyEnv: {},
        scrapeSimulate: false,
        sourceBrowserMode,
        browserPort,
        observePage: createFixtureObserveSourcePage({ fixtureStore }),
        resolveConsumerAccount: async () => ({ accountId: 'fixture-consumer' }),
        loadConsumerAuthState: () => ({ state: { cookies: [], origins: [] } }),
        deleteConsumerAuthState: async () => ({ removed: false, existed: false }),
        sleep: clock.sleep,
        now: clock.now,
      });
      return wrapFixtureSourceFetcher(baseFetcher, {
        browserPort,
        sourceBrowserMode,
        resolveSourceSessionMode,
        throwIfAborted,
      });
    });
    const categoryResolver = createLazyAsyncPort(['resolve'], async () => {
      const { createFixtureCategoryResolver } = await import('../../adapter/fixtures/goods-publish.js');
      return createFixtureCategoryResolver({ fixtureStore });
    });
    const draftEditor = createLazyAsyncPort(['openDraft', 'populateAndSaveDraft', 'submitDraft'], async () => {
      const [
        { createFixtureDraftSession, createFixtureOpenCategoryDraft },
        { createLiveMerchantDraftEditor },
        { convergeDynamicProperties, fullCountDiscountPayloadValue },
        { prepareEditPayload, verifyDraftDetail },
      ] = await Promise.all([
        import('../../adapter/fixtures/goods-publish.js'),
        import('../../adapter/goods-publish/merchant-draft-editor.js'),
        import('../../services/goods-publish/draft-planner.js'),
        import('../../services/goods-publish/draft-guard.js'),
      ]);
      return createLiveMerchantDraftEditor({
        endpoint: endpointPort,
        mode: 'fixture',
        clock,
        openCategoryDraft: createFixtureOpenCategoryDraft({ fixtureStore }),
        checkRisk: async () => {},
        convergeDynamic: convergeDynamicProperties,
        preparePayload: prepareEditPayload,
        verifyDetail: verifyDraftDetail,
        createDraftSession: ({ draft }) => createFixtureDraftSession({
          draft,
          fixtureStore,
          fullCountDiscountPayload: fullCountDiscountPayloadValue,
        }),
      });
    });
    return Object.freeze({ sourceFetcher, categoryResolver, draftEditor });
  }

  return Object.freeze({
    mode: 'fixture',
    browser,
    mall,
    auth,
    daemonProcess,
    endpointTransport,
    passwordLogin,
    interactiveLogin,
    consoleLoginDriver,
    createGoodsPublishPort,
    consoleExtraRoutes,
    fixture: createFixtureHelpers({ parsedEnv, mall, clock, seal }),
  });
}
