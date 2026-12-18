import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { navigatePageWithBudget } from '../../src/adapter/endpoint-attempt.js';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
import { TIMEOUTS } from '../../src/infra/timeouts.js';

function createFakePage({ currentUrl = 'about:blank', gotoImpl } = {}) {
  let urlValue = currentUrl;
  const gotoCalls = [];

  return {
    gotoCalls,
    url: () => urlValue,
    setUrl(nextUrl) {
      urlValue = nextUrl;
    },
    async goto(navUrl, options) {
      gotoCalls.push({ navUrl, options });
      if (gotoImpl) return gotoImpl(navUrl, options, (next) => { urlValue = next; });
      urlValue = navUrl;
    },
  };
}

describe('navigatePageWithBudget', () => {
  it('returns false without navigating when navUrl is absent', async () => {
    const page = createFakePage();
    const navigated = await navigatePageWithBudget(page, undefined, { name: 'test.noNav' }, {});
    assert.equal(navigated, false);
    assert.equal(page.gotoCalls.length, 0);
  });

  it('clamps goto timeout to navTimeout and remaining command budget', async () => {
    const page = createFakePage();
    let nowMs = 10_000;
    const clock = { now: () => nowMs };

    await navigatePageWithBudget(page, 'https://mms.pinduoduo.com/a', { name: 'test.default' }, {});
    assert.deepEqual(page.gotoCalls[0].options, {
      waitUntil: 'domcontentloaded',
      timeout: TIMEOUTS.QUICK_NAV,
    });

    await navigatePageWithBudget(
      page,
      'https://mms.pinduoduo.com/b',
      { name: 'test.custom', navTimeout: 5_000, nav: { waitUntil: 'load' } },
      { deadlineAt: nowMs + 12_000, clock },
    );
    assert.deepEqual(page.gotoCalls[1].options, { waitUntil: 'load', timeout: 5_000 });

    await navigatePageWithBudget(
      page,
      'https://mms.pinduoduo.com/c',
      { name: 'test.clamped', navTimeout: 15_000 },
      { deadlineAt: nowMs + 2_500, clock },
    );
    assert.deepEqual(page.gotoCalls[2].options, { waitUntil: 'domcontentloaded', timeout: 2_500 });
  });

  it('rejects before goto with E_TIMEOUT when aborted or deadline exhausted', async () => {
    const page = createFakePage();
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      navigatePageWithBudget(page, 'https://mms.pinduoduo.com/a', { name: 'test.abort' }, { signal: controller.signal }),
      { code: 'E_TIMEOUT', exitCode: ExitCodes.NETWORK },
    );
    await assert.rejects(
      navigatePageWithBudget(
        page,
        'https://mms.pinduoduo.com/a',
        { name: 'test.expired' },
        { deadlineAt: 1_000, clock: { now: () => 1_000 } },
      ),
      { code: 'E_TIMEOUT', exitCode: ExitCodes.NETWORK },
    );
    assert.equal(page.gotoCalls.length, 0);
  });

  it('propagates AbortSignal immediately while page.goto is in flight', async () => {
    const controller = new AbortController();
    const page = createFakePage({
      gotoImpl: () => new Promise(() => {}),
    });

    const pending = navigatePageWithBudget(
      page,
      'https://mms.pinduoduo.com/slow',
      { name: 'test.inflightAbort' },
      { signal: controller.signal },
    );
    controller.abort();

    await assert.rejects(pending, { code: 'E_TIMEOUT', exitCode: ExitCodes.NETWORK });
  });

  it('throws E_TIMEOUT when goto fails after deadline expiry and wraps other goto failures as E_NETWORK', async () => {
    let nowMs = 5_000;
    const clock = { now: () => nowMs };
    const deadlinePage = createFakePage({
      gotoImpl: async () => {
        nowMs = 6_000;
        throw new Error('Timeout 1000ms exceeded');
      },
    });
    await assert.rejects(
      navigatePageWithBudget(
        deadlinePage,
        'https://mms.pinduoduo.com/a',
        { name: 'test.deadlineDuringGoto' },
        { deadlineAt: 6_000, clock },
      ),
      { code: 'E_TIMEOUT', exitCode: ExitCodes.NETWORK },
    );

    const networkPage = createFakePage({
      gotoImpl: async () => { throw new Error('net::ERR_CONNECTION_RESET'); },
    });
    await assert.rejects(
      navigatePageWithBudget(
        networkPage,
        'https://mms.pinduoduo.com/fail',
        { name: 'test.netErr' },
        { deadlineAt: 10_000, clock: { now: () => 5_000 } },
      ),
      (err) => {
        assert.ok(err instanceof PddCliError);
        assert.equal(err.code, 'E_NETWORK');
        assert.equal(err.exitCode, ExitCodes.NETWORK);
        assert.match(err.message, /test\.netErr: navigation failed: net::ERR_CONNECTION_RESET/);
        assert.deepEqual(err.detail, { url: 'https://mms.pinduoduo.com/fail' });
        return true;
      },
    );
  });

  it('skips same-origin navigation only when skipIfSameOrigin is enabled', async () => {
    const page = createFakePage({ currentUrl: 'https://mms.pinduoduo.com/home' });
    const skipped = await navigatePageWithBudget(
      page,
      'https://mms.pinduoduo.com/orders',
      { name: 'test.sameOrigin' },
      {},
      { skipIfSameOrigin: true },
    );
    assert.equal(skipped, false);
    assert.equal(page.gotoCalls.length, 0);

    page.setUrl('https://other.example.com/landing');
    const navigated = await navigatePageWithBudget(
      page,
      'https://mms.pinduoduo.com/orders',
      { name: 'test.crossOrigin' },
      {},
      { skipIfSameOrigin: true },
    );
    assert.equal(navigated, true);
    assert.equal(page.gotoCalls.length, 1);
  });

  it('coalesces concurrent same-origin navigations into one page.goto while honoring caller abort', async () => {
    let releaseGoto;
    const page = createFakePage({
      currentUrl: 'about:blank',
      gotoImpl: (navUrl, _options, setUrl) => new Promise((resolve) => {
        releaseGoto = () => {
          setUrl(navUrl);
          resolve();
        };
      }),
    });

    const abortedFollower = new AbortController();
    const first = navigatePageWithBudget(
      page,
      'https://mms.pinduoduo.com/home/',
      { name: 'test.first' },
      {},
      { skipIfSameOrigin: true },
    );
    const second = navigatePageWithBudget(
      page,
      'https://mms.pinduoduo.com/orders',
      { name: 'test.second' },
      {},
      { skipIfSameOrigin: true },
    );
    const third = navigatePageWithBudget(
      page,
      'https://mms.pinduoduo.com/goods',
      { name: 'test.third' },
      { signal: abortedFollower.signal },
      { skipIfSameOrigin: true },
    );

    assert.equal(page.gotoCalls.length, 1);
    abortedFollower.abort();
    await assert.rejects(third, { code: 'E_TIMEOUT', exitCode: ExitCodes.NETWORK });

    releaseGoto();
    assert.deepEqual(await Promise.all([first, second]), [true, false]);
    assert.equal(page.gotoCalls.length, 1);
  });

  it('waits for an in-flight same-origin navigation even after page.url updates before DOMContentLoaded', async () => {
    let releaseGoto;
    const page = createFakePage({
      currentUrl: 'about:blank',
      gotoImpl: (navUrl, _options, setUrl) => {
        setUrl(navUrl);
        return new Promise((resolve) => {
          releaseGoto = resolve;
        });
      },
    });

    const first = navigatePageWithBudget(
      page,
      'https://mms.pinduoduo.com/home/',
      { name: 'test.leader' },
      {},
      { skipIfSameOrigin: true },
    );
    assert.equal(page.url(), 'https://mms.pinduoduo.com/home/');

    let followerSettled = false;
    const second = (async () => {
      const result = await navigatePageWithBudget(
        page,
        'https://mms.pinduoduo.com/orders',
        { name: 'test.follower' },
        {},
        { skipIfSameOrigin: true },
      );
      followerSettled = true;
      return result;
    })();

    await Promise.resolve();
    await Promise.resolve();
    assert.equal(followerSettled, false);
    assert.equal(page.gotoCalls.length, 1);

    releaseGoto();
    assert.deepEqual(await Promise.all([first, second]), [true, false]);
    assert.equal(followerSettled, true);
  });
});
