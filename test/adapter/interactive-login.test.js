import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import { createCandidateSeal } from '../../src/infra/candidate-seal.js';
import { ExitCodes } from '../../src/infra/errors.js';

async function setupInteractiveLogin({ snapshotCookies = [] } = {}) {
  vi.resetModules();
  const contexts = [];
  const makePage = (context) => ({
    context: () => context,
    goto: async () => {},
    waitForTimeout: async () => {},
    close: async () => {},
  });

  const browser = {
    version: vi.fn(async () => '136.0.1'),
    close: vi.fn(async () => {}),
    contexts: () => contexts,
    newContext: vi.fn(async (options = {}) => {
      const isSnapshot = contexts.length > 0;
      const contextCookies = isSnapshot ? snapshotCookies : (options.storageState?.cookies ?? []);
      const context = {
        browser: () => browser,
        newPage: vi.fn(async () => makePage(context)),
        addInitScript: vi.fn(async () => {}),
        cookies: vi.fn(async () => contextCookies),
        storageState: vi.fn(async () => ({ cookies: contextCookies, origins: [] })),
        close: vi.fn(async () => {}),
      };
      contexts.push(context);
      return context;
    }),
  };

  vi.doMock('patchright', () => ({ chromium: { launch: vi.fn(async () => browser) } }));
  const interactive = await import('../../src/adapter/interactive-login.js');
  return { browser, contexts, ...interactive };
}

describe('interactive-login legacy stored-session verification without browserPort', () => {
  it('passes createSnapshotContext into checkStoredSession and defaultCheckStoredSession so verifyLiveMerchantContext does not throw E_CONFIG_INVALID', async () => {
    const { loginMerchantInteractive } = await setupInteractiveLogin({ snapshotCookies: [] });
    const seal = createCandidateSeal();
    const storedState = { cookies: [{ name: 'PASS_ID', value: 'stored-pass' }], origins: [] };
    const seenTasks = [];

    try {
      await assert.rejects(
        loginMerchantInteractive({
          transaction: { state: storedState },
          headed: true,
          timeoutMs: 20,
          seal,
          checkStoredSession: async (checkTarget, checkTask) => {
            seenTasks.push({ checkTarget, checkTask });
            const { verifyStoredMerchant } = await import('../../src/adapter/merchant-auth-storage.js');
            const result = await verifyStoredMerchant(checkTarget, storedState, checkTask);
            return { result };
          },
        }),
        (err) => err?.code === 'E_AUTH_TIMEOUT',
      );

      assert.equal(seenTasks.length, 1);
      assert.equal(typeof seenTasks[0].checkTask.createSnapshotContext, 'function');

      const { loginMerchantInteractive: loginDefaultPath, contexts } = await setupInteractiveLogin({ snapshotCookies: [] });
      await assert.rejects(
        loginDefaultPath({
          transaction: { state: storedState },
          headed: true,
          timeoutMs: 20,
          seal,
        }),
        (err) => err?.code === 'E_AUTH_TIMEOUT',
      );
      assert.ok(contexts.length >= 2);
    } finally {
      vi.doUnmock('patchright');
    }
  });
});

describe('loginConsumerInteractive wait error classification', () => {
  function fakeConsumerBrowserPort(waitError) {
    const page = {
      url: () => 'https://mobile.yangkeduo.com/login.html',
      goto: vi.fn(async () => {}),
      on: vi.fn(),
      off: vi.fn(),
      waitForURL: vi.fn(async () => { throw waitError; }),
    };
    const context = { storageState: vi.fn(async () => ({ cookies: [], origins: [] })) };
    return { openSession: vi.fn(async () => ({ context, page, close: vi.fn(async () => {}) })) };
  }

  it('preserves E_AUTH_TIMEOUT for genuine TimeoutError', async () => {
    const { loginConsumerInteractive } = await import('../../src/adapter/interactive-login.js');
    const timeoutErr = new Error('deadline exceeded');
    timeoutErr.name = 'TimeoutError';
    await assert.rejects(
      loginConsumerInteractive({ browserPort: fakeConsumerBrowserPort(timeoutErr), timeoutMs: 5000 }),
      (err) => err?.code === 'E_AUTH_TIMEOUT' && err?.exitCode === ExitCodes.AUTH && err?.message.includes('消费端登录超时'),
    );
  });

  it('surfaces non-timeout navigation/page-close errors as E_AUTH_FLOW_FAILED with a safe category message', async () => {
    const { loginConsumerInteractive } = await import('../../src/adapter/interactive-login.js');
    await assert.rejects(
      loginConsumerInteractive({
        browserPort: fakeConsumerBrowserPort(new Error('Target page, context or browser has been closed')),
        timeoutMs: 5000,
      }),
      (err) => err?.code === 'E_AUTH_FLOW_FAILED'
        && err?.exitCode === ExitCodes.AUTH
        && err?.message === '消费端登录失败：浏览器或登录页面已关闭',
    );
  });

  it('redacts sensitive URLs and ignores timeout words inside URLs on navigation failures', async () => {
    const { loginConsumerInteractive } = await import('../../src/adapter/interactive-login.js');
    const navErr = new Error(
      'page.waitForURL: Navigation failed\nCall log:\n  - navigated to "https://mobile.yangkeduo.com/login?token=SECRET_TOKEN&mobile=13800138000&reason=timeout"',
    );
    await assert.rejects(
      loginConsumerInteractive({
        browserPort: fakeConsumerBrowserPort(navErr),
        timeoutMs: 5000,
      }),
      (err) => err?.code === 'E_AUTH_FLOW_FAILED'
        && err?.exitCode === ExitCodes.AUTH
        && err?.message === '消费端登录失败：登录页面导航失败'
        && !err.message.includes('SECRET_TOKEN')
        && !err.message.includes('13800138000')
        && !err.message.includes('https://'),
    );
  });

  it('rethrows PddCliError from waitForURL without wrapping it as timeout', async () => {
    const { PddCliError: FreshPddCliError } = await import('../../src/infra/errors.js');
    const { loginConsumerInteractive } = await import('../../src/adapter/interactive-login.js');
    const expected = new FreshPddCliError({ code: 'E_NETWORK', message: 'synthetic nav error', exitCode: ExitCodes.NETWORK });
    await assert.rejects(
      loginConsumerInteractive({ browserPort: fakeConsumerBrowserPort(expected), timeoutMs: 5000 }),
      (err) => err === expected,
    );
  });
});
