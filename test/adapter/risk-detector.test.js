import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { PddCliError, ExitCodes } from '../../src/infra/errors.js';
import {
  detectLoginRedirect,
  detectPageRisk,
  assertNoLoginRedirect,
} from '../../src/adapter/goods-publish/risk-detector.js';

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

function parseCompoundSelector(source) {
  const parts = [];
  let rest = source;
  while (rest.length > 0) {
    let m = rest.match(/^\[([a-z-]+)(=|\*=)"([^"]*)"(?:\s+([is]))?\]/i);
    if (m) {
      const [, attr, op, value, flag] = m;
      parts.push({
        kind: 'attr',
        attr: attr.toLowerCase(),
        op,
        value,
        caseInsensitive: flag?.toLowerCase() === 'i',
      });
      rest = rest.slice(m[0].length);
      continue;
    }
    m = rest.match(/^#([a-zA-Z0-9_-]+)/);
    if (m) {
      parts.push({ kind: 'id', value: m[1] });
      rest = rest.slice(m[0].length);
      continue;
    }
    m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
    if (m) {
      parts.push({ kind: 'class', value: m[1] });
      rest = rest.slice(m[0].length);
      continue;
    }
    m = rest.match(/^([a-z][a-z0-9-]*)/i);
    if (m) {
      parts.push({ kind: 'tag', value: m[1].toLowerCase() });
      rest = rest.slice(m[0].length);
      continue;
    }
    throw new Error(`Unsupported selector syntax: ${source}`);
  }
  return parts;
}

function parseComplexSelector(source) {
  const compounds = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '"') inQuotes = !inQuotes;
    if (!inQuotes && /\s/.test(ch)) {
      const openBrackets = (current.match(/\[/g)?.length || 0) - (current.match(/\]/g)?.length || 0);
      if (openBrackets === 0) {
        if (current) {
          compounds.push(parseCompoundSelector(current));
          current = '';
        }
        continue;
      }
    }
    current += ch;
  }
  if (current) compounds.push(parseCompoundSelector(current));
  return compounds;
}

function parseSelectorList(selectorList) {
  return selectorList.split(',').map((part) => parseComplexSelector(part.trim())).filter((c) => c.length > 0);
}

function matchesCompound(el, compound) {
  return compound.every((part) => {
    if (part.kind === 'tag') return el.tagName.toLowerCase() === part.value;
    if (part.kind === 'id') return el.getAttribute('id') === part.value;
    if (part.kind === 'class') return el.className.split(/\s+/).filter(Boolean).includes(part.value);
    const raw = part.attr === 'class' ? el.className : el.getAttribute(part.attr);
    if (raw == null) return false;
    const actual = part.caseInsensitive ? String(raw).toLowerCase() : String(raw);
    const expected = part.caseInsensitive ? part.value.toLowerCase() : part.value;
    if (part.op === '=') return actual === expected;
    if (part.op === '*=') return actual.includes(expected);
    throw new Error(`Unsupported attribute operator: ${part.op}`);
  });
}

function matchesComplex(el, compounds) {
  if (!el || compounds.length === 0) return false;
  if (!matchesCompound(el, compounds[compounds.length - 1])) return false;
  let cursor = el.parent;
  for (let i = compounds.length - 2; i >= 0; i -= 1) {
    let found = null;
    while (cursor) {
      if (matchesCompound(cursor, compounds[i])) {
        found = cursor;
        break;
      }
      cursor = cursor.parent;
    }
    if (!found) return false;
    cursor = found.parent;
  }
  return true;
}

function makeDomNode({
  tag = 'div',
  className = '',
  id = '',
  role = '',
  ariaModal = false,
  visible = true,
  width = 400,
  height = 240,
  attrs = {},
  children = [],
} = {}, parent = null) {
  const node = {
    tagName: tag.toUpperCase(),
    className,
    parent,
    children: [],
    visible,
    getAttribute(name) {
      if (name === 'id') return id || null;
      if (name === 'role') return role || null;
      if (name === 'aria-modal') return ariaModal ? 'true' : null;
      if (name === 'class') return className || null;
      if (Object.hasOwn(attrs, name)) return attrs[name];
      return null;
    },
    getBoundingClientRect: () => ({ width, height }),
    closest(selectorList) {
      const selectors = parseSelectorList(selectorList);
      let cursor = node;
      while (cursor) {
        if (selectors.some((complex) => matchesComplex(cursor, complex))) return cursor;
        cursor = cursor.parent;
      }
      return null;
    },
  };
  node.children = children.map((child) => makeDomNode(child, node));
  return node;
}

function collectNodes(roots) {
  const all = [];
  const visit = (node) => {
    all.push(node);
    for (const child of node.children) visit(child);
  };
  for (const root of roots) visit(root);
  return all;
}

function makeCssMockPage({ url = 'https://mms.pinduoduo.com/goods/edit', tree = [] } = {}) {
  const nodes = collectNodes(tree.map((item) => makeDomNode(item)));
  const queriedSelectors = [];
  const parseErrors = [];

  return {
    url: () => url,
    queriedSelectors,
    parseErrors,
    locator(selector) {
      queriedSelectors.push(selector);
      let selectors;
      try {
        selectors = parseSelectorList(selector);
      } catch (err) {
        parseErrors.push({ selector, message: err.message });
        throw err;
      }
      const matched = nodes.filter((node) => selectors.some((complex) => matchesComplex(node, complex)));
      const handles = matched.map((node) => ({
        async isVisible() {
          return node.visible;
        },
        async evaluate(fn) {
          return fn(node);
        },
      }));
      return {
        async count() {
          return handles.length;
        },
        nth(index) {
          return handles[index];
        },
        first() {
          return handles[0] ?? {
            async isVisible() {
              return false;
            },
          };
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
        'class*="punish" i': [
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
      page.queriedSelectors.every((sel) => !/^div\[class\*="(?:punish|risk|restrict)"(?:\s+i)?\]$/i.test(sel)),
      'RISK_MODAL_SELECTORS must not use bare div[class*="punish|risk|restrict"] selectors',
    );
  });

  it('ignores notice-bar even when wrapped inside a layout overlay container', async () => {
    const page = makeMockPage({
      matches: {
        'class*="punish" i': [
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
        'class*="risk" i': [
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
        'class*="punish" i': [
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

  it('detectLoginRedirect and assertNoLoginRedirect check only URLs without touching the DOM', async () => {
    const makeUrlOnlyPage = (url) => {
      let domCalls = 0;
      return {
        url: () => url,
        get domCalls() { return domCalls; },
        locator() {
          domCalls += 1;
          throw new Error('locator must not be called');
        },
        evaluate() {
          domCalls += 1;
          throw new Error('evaluate must not be called');
        },
      };
    };

    const homePage = makeUrlOnlyPage('https://mms.pinduoduo.com/home/');
    assert.deepEqual(detectLoginRedirect(homePage, { phase: 'submit:before' }), {
      detected: false,
      type: null,
      phase: 'submit:before',
      url: 'https://mms.pinduoduo.com/home/',
      selectors: [],
    });
    await assertNoLoginRedirect(homePage, { phase: 'submit:before' });
    assert.equal(homePage.domCalls, 0);

    for (const loginUrl of [
      'https://mms.pinduoduo.com/login',
      'https://mms.pinduoduo.com/passport/index',
      'https://login.pinduoduo.com/?redirect=home',
    ]) {
      const loginPage = makeUrlOnlyPage(loginUrl);
      assert.deepEqual(detectLoginRedirect(loginPage, { phase: 'submit:after' }), {
        detected: true,
        type: 'login-redirect',
        phase: 'submit:after',
        url: loginUrl,
        selectors: [],
      });
      await assert.rejects(
        () => assertNoLoginRedirect(loginPage, { phase: 'submit:after' }),
        (err) => err instanceof PddCliError
          && err.code === 'E_AUTH_EXPIRED'
          && err.exitCode === ExitCodes.AUTH
          && err.detail?.phase === 'submit:after'
          && err.detail?.url === loginUrl,
      );
      assert.equal(loginPage.domCalls, 0);
    }

    for (const invalidPage of [null, undefined, {}, { url: () => undefined }]) {
      assert.deepEqual(detectLoginRedirect(invalidPage, { phase: 'guard' }), {
        detected: false,
        type: null,
        phase: 'guard',
        url: '',
        selectors: [],
      });
      await assertNoLoginRedirect(invalidPage, { phase: 'guard' });
    }
  });

  it('detectPageRisk detects login-redirect and risk-modal signals', async () => {
    const loginPage = makeMockPage({ url: 'https://login.pinduoduo.com/?redirect=home' });
    const loginSignal = await detectPageRisk(loginPage, { phase: 'open' });
    assert.equal(loginSignal.detected, true);
    assert.equal(loginSignal.type, 'login-redirect');
    assert.deepEqual(loginSignal.selectors, []);
    assert.equal(loginPage.queriedSelectors.length, 0);

    const riskPage = makeMockPage({
      matches: {
        'class*="restrict" i': [
          { visible: true, tag: 'div', className: 'restrict-overlay', width: 600, height: 400 },
        ],
      },
    });
    const riskSignal = await detectPageRisk(riskPage, { phase: 'submit:before' });
    assert.equal(riskSignal.detected, true);
    assert.equal(riskSignal.type, 'risk-modal');
    assert.equal(riskSignal.match?.className, 'restrict-overlay');
  });

  it('never passes deprecated timeout option to locator.isVisible()', async () => {
    const page = makeMockPage({
      matches: {
        'div[class*="slider"]': [{ visible: false, tag: 'div', className: 'slider-a' }],
        'class*="risk" i': [{ visible: false, tag: 'div', className: 'risk-modal' }],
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

  it('enforces case-sensitivity in CSS mock unless the i flag is present', () => {
    const node = makeDomNode({ className: 'riskModal' });
    assert.equal(node.closest('[class*="modal"]'), null);
    assert.equal(node.closest('[class*="modal" i]'), node);
  });

  it('matches camelCase and uppercase risk modals and ancestors via CSS i-flag selectors', async () => {
    const cases = [
      {
        name: 'riskModal without ARIA',
        tree: [{ className: 'riskModal' }],
        expectedClass: 'riskModal',
      },
      {
        name: 'punishDialog without ARIA',
        tree: [{ className: 'punishDialog' }],
        expectedClass: 'punishDialog',
      },
      {
        name: 'PUNISH_MODAL without ARIA',
        tree: [{ className: 'PUNISH_MODAL' }],
        expectedClass: 'PUNISH_MODAL',
      },
      {
        name: 'RestrictOverlay without ARIA',
        tree: [{ className: 'RestrictOverlay' }],
        expectedClass: 'RestrictOverlay',
      },
      {
        name: 'MaskWrap ancestor with riskContent child',
        tree: [{ className: 'MaskWrap', children: [{ className: 'riskContent' }] }],
        expectedClass: 'riskContent',
      },
      {
        name: 'PopupShell ancestor with RISK_BODY child',
        tree: [{ className: 'PopupShell', children: [{ className: 'RISK_BODY' }] }],
        expectedClass: 'RISK_BODY',
      },
    ];

    for (const { name, tree, expectedClass } of cases) {
      const page = makeCssMockPage({ tree });
      const signal = await detectPageRisk(page, { phase: 'submit:before' });
      assert.deepEqual(page.parseErrors, [], `${name}: unexpected selector parse error`);
      assert.equal(signal.detected, true, `${name}: expected risk-modal detection`);
      assert.equal(signal.type, 'risk-modal', name);
      assert.equal(signal.match.className, expectedClass, name);
    }
  });

  it('ignores non-modal and camelCase notice-bar elements under strict CSS i-flag matching', async () => {
    const cases = [
      {
        name: 'standalone punish-notice-bar_wrapper__1huTq',
        tree: [{ className: 'punish-notice-bar_wrapper__1huTq' }],
      },
      {
        name: 'camelCase punishNoticeBar ancestor inside MaskWrap',
        tree: [{
          className: 'MaskWrap',
          children: [{
            className: 'punishNoticeBar',
            children: [{ className: 'punishContent' }],
          }],
        }],
      },
    ];

    for (const { name, tree } of cases) {
      const page = makeCssMockPage({ tree });
      const signal = await detectPageRisk(page, { phase: 'submit:before' });
      assert.deepEqual(page.parseErrors, [], `${name}: unexpected selector parse error`);
      assert.equal(signal.detected, false, `${name}: expected notice bar to be ignored`);
      assert.equal(signal.type, null, name);
    }
  });
});
