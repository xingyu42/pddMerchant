import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';

async function setupBrowser() {
  vi.resetModules();
  const contexts = [];
  const browser = {
    version: vi.fn(async () => '136.0.1'), close: vi.fn(async () => {}),
    contexts: () => contexts,
    newContext: vi.fn(async () => {
      const context = { newPage: vi.fn(async () => ({})), addInitScript: vi.fn(async () => {}), close: vi.fn(async () => {}) };
      contexts.push(context);
      return context;
    }),
  };
  vi.doMock('patchright', () => ({ chromium: { launch: vi.fn(async () => browser) } }));
  const runtime = await import('../../src/adapter/browser.js');
  await runtime.launchBrowser();
  return { browser, runtime, contexts, launch: (await import('patchright')).chromium.launch };
}

describe('frozen authentication context', () => {
  it('marks only daemon-owned launches in headless and headed modes on bundled chromium', async () => {
    const { browser, runtime, launch } = await setupBrowser();
    try {
      assert.equal(launch.mock.calls[0][0].channel, 'chromium');
      assert.deepEqual(launch.mock.calls[0][0].args, ['--enable-gpu']);
      await runtime.launchBrowser({ ownerTag: 'lease-123' });
      assert.equal(launch.mock.calls.at(-1)[0].channel, 'chromium');
      assert.deepEqual(launch.mock.calls.at(-1)[0].args, ['--enable-gpu', '--pdd-cli-daemon=lease-123']);
      await runtime.launchBrowser({ headed: true, ownerTag: 'lease-123' });
      assert.equal(launch.mock.calls.at(-1)[0].channel, 'chromium');
      assert.deepEqual(launch.mock.calls.at(-1)[0].args, ['--pdd-cli-daemon=lease-123']);
      const callCountBeforeError = launch.mock.calls.length;
      const launchError = new Error("Chromium distribution 'chromium' is not found");
      launch.mockRejectedValueOnce(launchError);
      await assert.rejects(runtime.launchBrowser({ ownerTag: 'fail' }), (err) => err === launchError);
      assert.equal(launch.mock.calls.length, callCountBeforeError + 1);
    } finally { await runtime.closeBrowser(browser); vi.doUnmock('patchright'); }
  });
  it('accepts internal storageState input without leaking source metadata or rereading a file', async () => {
    const { browser, runtime } = await setupBrowser();
    try {
      const state = { cookies: [{ name: 'PASS_ID', value: 'synthetic' }], origins: [], merchant_auth: { repair_credential: 'secret' } };
      await runtime.launchBrowser({ storageState: state });
      const options = browser.newContext.mock.calls.at(-1)[0];
      assert.deepEqual(Object.keys(options.storageState).sort(), ['cookies', 'origins']);
      state.cookies[0].value = 'changed';
      assert.equal(options.storageState.cookies[0].value, 'synthetic');
      await assert.rejects(runtime.launchBrowser({ storageState: { cookies: [] } }), { code: 'E_BROWSER_RUNTIME' });
    } finally { await runtime.closeBrowser(browser); vi.doUnmock('patchright'); }
  });

  it('copies standard storage fields without passing merchant metadata to the browser', async () => {
    const { browser, runtime } = await setupBrowser();
    try {
      const state = { cookies: [{ name: 'PASS_ID', value: 'synthetic' }], origins: [], merchant_auth: { mallId: '900001' } };
      const context = await runtime.createSnapshotContext(browser, state);
      const options = browser.newContext.mock.calls[1][0];
      assert.deepEqual(Object.keys(options.storageState).sort(), ['cookies', 'origins']);
      state.cookies[0].value = 'changed';
      assert.equal(options.storageState.cookies[0].value, 'synthetic');
      assert.equal(context.addInitScript.mock.calls.length, 1);
      await context.close();
    } finally { await runtime.closeBrowser(browser); vi.doUnmock('patchright'); }
  });

  it('passes consumer storage state only in memory and strips merchant metadata', async () => {
    const { browser, runtime } = await setupBrowser();
    try {
      const state = { cookies: [], origins: [], merchant_auth: { mall_id: '900001' } };
      const consumer = await runtime.createConsumerContext(browser, { storageState: state, proxy: { server: 'http://synthetic' } });
      const options = browser.newContext.mock.calls.at(-1)[0];
      assert.deepEqual(options.storageState, { cookies: [], origins: [] });
      assert.deepEqual(options.proxy, { server: 'http://synthetic' });
      await consumer.close();
    } finally { await runtime.closeBrowser(browser); vi.doUnmock('patchright'); }
  });

  it('rejects malformed snapshots and unknown browser owners without creating contexts', async () => {
    const { browser, runtime } = await setupBrowser();
    try {
      await assert.rejects(runtime.createSnapshotContext(browser, { cookies: [] }), (error) => error.code === 'E_BROWSER_RUNTIME');
      await assert.rejects(runtime.createSnapshotContext({}, { cookies: [], origins: [] }), (error) => error.code === 'E_BROWSER_RUNTIME');
      assert.equal(browser.newContext.mock.calls.length, 1);
    } finally { await runtime.closeBrowser(browser); vi.doUnmock('patchright'); }
  });

  it('closes a partial context when consistency initialization fails', async () => {
    const { browser, runtime } = await setupBrowser();
    const failure = new Error('synthetic init failure');
    const broken = { addInitScript: vi.fn(async () => { throw failure; }), close: vi.fn(async () => {}) };
    browser.newContext.mockResolvedValueOnce(broken);
    try {
      await assert.rejects(runtime.createSnapshotContext(browser, { cookies: [], origins: [] }), (error) => error === failure);
      assert.equal(broken.close.mock.calls.length, 1);
    } finally { await runtime.closeBrowser(browser); vi.doUnmock('patchright'); }
  });
});
