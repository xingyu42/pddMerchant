import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { PddCliError, ExitCodes } from '../../src/infra/errors.js';
import { detectPageRisk, assertNoRiskControl } from '../../src/adapter/goods-publish/risk-detector.js';

function makeElementHandle({
  visible = false,
  tag = 'div',
  className = '',
  role = '',
  width = 0,
  height = 0,
  ariaModal = false,
  hasModalAncestor = false,
  ancestorIsNoticeBar = false,
  extra = {},
  onIsVisible = null,
} = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    className,
    getAttribute(name) {
      if (name === 'role') return role || null;
      if (name === 'aria-modal') return ariaModal ? 'true' : null;
      if (name === 'class') return className || null;
      if (Object.hasOwn(extra, name)) return extra[name];
      return null;
    },
    getBoundingClientRect: () => ({ width, height }),
    closest(selector) {
      if (selector.includes('notice-bar')) return ancestorIsNoticeBar ? {} : null;
      if (selector.includes('role="dialog"')) {
        const selfModal = role === 'dialog'
          || role === 'alertdialog'
          || ariaModal
          || /(?:modal|dialog|overlay|popup|mask)/i.test(className);
        return selfModal || hasModalAncestor ? {} : null;
      }
      return null;
    },
    ...extra,
  };

  return {
    async isVisible(...args) {
      if (onIsVisible) onIsVisible(args);
      return visible;
    },
    async evaluate(fn) {
      return fn(el);
    },
  };
}

function makeMockPage({ url = 'https://mms.pinduoduo.com/home/', matches = {} } = {}) {
  const isVisibleCalls = [];
  const queriedSelectors = [];

  const recordVisible = (selector, index) => (args) => {
    isVisibleCalls.push({ selector, index, args });
  };

  const resolveItems = (selector) => {
    for (const [key, list] of Object.entries(matches)) {
      if (selector === key || selector.includes(key)) {
        return list.map((item, index) => (
          makeElementHandle({ ...item, onIsVisible: recordVisible(selector, index) })
        ));
      }
    }
    return [];
  };

  return {
    url: () => url,
    isVisibleCalls,
    queriedSelectors,
    locator(selector) {
      queriedSelectors.push(selector);
      const items = resolveItems(selector);
      return {
        async count() {
          return items.length;
        },
        nth(index) {
          return items[index];
        },
        first() {
          return items[0] ?? makeElementHandle({
            visible: false,
            onIsVisible: recordVisible(selector, 0),
          });
        },
      };
    },
  };
}

describe('risk-detector', () => {
  it('ignores non-modal punish-notice-bar_wrapper__* elements on /home/', async () => {
    const page = makeMockPage({
      url: 'https://mms.pinduoduo.com/home/',
      matches: {
        // Simulate even a broad mock match where the notice bar is returned for punish selectors
        'class*="punish"': [
          {
            visible: true,
            tag: 'div',
            className: 'punish-notice-bar_wrapper__1huTq',
            role: '',
            width: 1280,
            height: 40,
            ariaModal: false,
            hasModalAncestor: false,
          },
        ],
      },
    });

    const signal = await detectPageRisk(page, { phase: 'draft:open' });
    assert.equal(signal.detected, false);
    assert.equal(signal.type, null);
    assert.equal(signal.phase, 'draft:open');
    assert.ok(
      page.queriedSelectors.every((sel) => sel !== 'div[class*="punish"]' && sel !== 'div[class*="risk"]' && sel !== 'div[class*="restrict"]'),
      'RISK_MODAL_SELECTORS must not use bare div[class*="punish|risk|restrict"] selectors',
    );
  });

  it('ignores notice-bar even when wrapped inside a layout overlay container', async () => {
    const page = makeMockPage({
      matches: {
        'class*="punish"': [
          {
            visible: true,
            tag: 'div',
            className: 'punish-notice-bar_wrapper__1huTq',
            role: 'status',
            width: 1280,
            height: 40,
            hasModalAncestor: true,
            ancestorIsNoticeBar: true,
          },
        ],
      },
    });

    const signal = await detectPageRisk(page, { phase: 'submit:before' });
    assert.equal(signal.detected, false);
  });

  it('detects a visible real risk modal/dialog with sanitized match metadata', async () => {
    const longClass = `ant-modal-wrap risk-confirm-dialog ${'x'.repeat(160)}`;
    const page = makeMockPage({
      matches: {
        'class*="risk"': [
          {
            visible: true,
            tag: 'DIV',
            className: longClass,
            role: 'dialog',
            width: 480.4,
            height: 320.6,
            ariaModal: true,
            extra: {
              innerText: 'SENSITIVE_USER_PHONE_13800138000',
              href: 'https://example.com?token=SECRET',
              src: 'https://example.com/captcha.png?uin=SECRET',
            },
          },
        ],
      },
    });

    const signal = await detectPageRisk(page, { phase: 'edit:before' });
    assert.equal(signal.detected, true);
    assert.equal(signal.type, 'risk-modal');
    assert.equal(signal.phase, 'edit:before');
    assert.equal(signal.selectors.length, 1);
    assert.deepEqual(Object.keys(signal.match).sort(), ['className', 'height', 'role', 'tag', 'width']);
    assert.equal(signal.match.tag, 'div');
    assert.equal(signal.match.role, 'dialog');
    assert.equal(signal.match.width, 480);
    assert.equal(signal.match.height, 321);
    assert.equal(signal.match.className.length, 120);
    assert.equal(JSON.stringify(signal).includes('13800138000'), false);
    assert.equal(JSON.stringify(signal).includes('SECRET'), false);
  });

  it('detects a visible real risk modal when the first match is hidden ([false, true])', async () => {
    const page = makeMockPage({
      matches: {
        'class*="punish"': [
          {
            visible: false,
            tag: 'div',
            className: 'punish-modal-hidden',
            role: 'dialog',
            width: 0,
            height: 0,
          },
          {
            visible: true,
            tag: 'div',
            className: 'punish-modal-active',
            role: 'dialog',
            width: 500,
            height: 300,
          },
        ],
      },
    });

    const signal = await detectPageRisk(page, { phase: 'submit:before' });
    assert.equal(signal.detected, true);
    assert.equal(signal.type, 'risk-modal');
    assert.equal(signal.match.className, 'punish-modal-active');
    assert.equal(signal.match.width, 500);
    assert.equal(signal.match.height, 300);
  });

  it('detects captcha and slider even when the first match is hidden ([false, true])', async () => {
    const sliderPage = makeMockPage({
      matches: {
        'div[class*="slider"]': [
          { visible: false, tag: 'div', className: 'slider-placeholder', width: 0, height: 0 },
          { visible: true, tag: 'div', className: 'slider-captcha-box', role: 'dialog', width: 320, height: 220 },
        ],
      },
    });

    const sliderSignal = await detectPageRisk(sliderPage, { phase: 'source-navigate' });
    assert.equal(sliderSignal.detected, true);
    assert.equal(sliderSignal.type, 'slider');
    assert.equal(sliderSignal.match.className, 'slider-captcha-box');

    const captchaPage = makeMockPage({
      matches: {
        'img[src*="captcha"]': [
          { visible: false, tag: 'img', className: 'captcha-hidden', width: 0, height: 0 },
          { visible: true, tag: 'img', className: 'captcha-img', width: 140, height: 48 },
        ],
      },
    });

    const captchaSignal = await detectPageRisk(captchaPage, { phase: 'source-warmup' });
    assert.equal(captchaSignal.detected, true);
    assert.equal(captchaSignal.type, 'captcha');
    assert.equal(captchaSignal.match.tag, 'img');
    assert.equal(captchaSignal.match.className, 'captcha-img');
  });

  it('detects login-redirect and maps errors properly in assertNoRiskControl', async () => {
    const loginPage = makeMockPage({ url: 'https://login.pinduoduo.com/?redirect=home' });
    const loginSignal = await detectPageRisk(loginPage, { phase: 'open' });
    assert.equal(loginSignal.detected, true);
    assert.equal(loginSignal.type, 'login-redirect');
    assert.deepEqual(loginSignal.selectors, []);

    await assert.rejects(
      () => assertNoRiskControl(loginPage, { phase: 'open' }),
      (err) => err instanceof PddCliError && err.code === 'E_AUTH_EXPIRED' && err.exitCode === ExitCodes.AUTH,
    );

    const riskPage = makeMockPage({
      matches: {
        'class*="restrict"': [
          { visible: true, tag: 'div', className: 'restrict-overlay', width: 600, height: 400 },
        ],
      },
    });
    await assert.rejects(
      () => assertNoRiskControl(riskPage, { phase: 'submit:before' }),
      (err) => err instanceof PddCliError && err.code === 'E_RISK_CONTROL' && err.detail?.match?.className === 'restrict-overlay',
    );
  });

  it('never passes deprecated timeout option to locator.isVisible()', async () => {
    const page = makeMockPage({
      matches: {
        'div[class*="slider"]': [{ visible: false, tag: 'div', className: 'slider-a' }],
        'class*="risk"': [{ visible: false, tag: 'div', className: 'risk-modal' }],
      },
    });

    await detectPageRisk(page, { phase: 'check' });
    assert.ok(page.isVisibleCalls.length > 0);
    for (const call of page.isVisibleCalls) {
      assert.deepEqual(call.args, []);
    }
  });

  it('supports simple fallback mocks that only expose first().isVisible()', async () => {
    const isVisibleArgs = [];
    const page = {
      url: () => 'https://mms.pinduoduo.com/home/',
      locator(selector) {
        return {
          first() {
            return {
              async isVisible(...args) {
                isVisibleArgs.push(args);
                return selector === '#captcha';
              },
            };
          },
        };
      },
    };

    const signal = await detectPageRisk(page, { phase: 'fallback' });
    assert.equal(signal.detected, true);
    assert.equal(signal.type, 'captcha');
    assert.deepEqual(signal.selectors, ['#captcha']);
    assert.equal(Object.hasOwn(signal, 'match'), false);
    for (const args of isVisibleArgs) {
      assert.deepEqual(args, []);
    }
  });
});
