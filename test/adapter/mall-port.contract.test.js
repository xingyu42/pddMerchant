import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { afterEach, describe, it, vi } from 'vitest';
import { createLiveMallPort, currentLiveMall, detectLiveMallContext, listMalls, switchTo } from '../../src/adapter/mall-reader.js';
import { createFixtureMallPort } from '../../src/adapter/fixtures/mall.js';
import { FixtureStore } from '../../src/adapter/fixtures/core.js';
import { createInMemoryMallPort } from '../helpers/in-memory-ports.js';
import { createCliSandbox } from '../helpers/isolated-cli.js';
import { toShopListView } from '../../src/services/shops.js';

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');

function installWebpackPageApiWindow(client) {
  const webpackRequire = {
    c: { reqMod: { exports: client } },
    m: {},
  };
  const runtime = [];
  runtime.push = (entry) => {
    const callback = entry[2];
    if (typeof callback === 'function') callback(webpackRequire);
  };
  Object.defineProperty(globalThis, 'window', {
    value: { webpackChunk_mall_test: runtime },
    configurable: true,
    writable: true,
  });
}

function restoreGlobalWindow() {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
  } else {
    delete globalThis.window;
  }
}

function createMockPageApiClient({ post = vi.fn(), get = vi.fn() } = {}) {
  return {
    fetch: vi.fn(),
    get,
    post,
    put: vi.fn(),
    del: vi.fn(),
    redirectToLogin: vi.fn(),
  };
}

function createFakeMallPage({
  activeId = '900001',
  activeName = 'Shop A',
  malls = [
    { mallId: 900001, mallName: 'Shop A' },
    { mallId: 900002, mallName: 'Shop B' },
  ],
} = {}) {
  const state = { activeId, activeName, malls };
  const page = {
    url: () => 'https://mms.pinduoduo.com/home',
    context: () => ({ cookies: async () => [] }),
    async evaluate(fn, arg) {
      const previous = {
        __PRELOADED_STATE__: globalThis.__PRELOADED_STATE__,
      };
      globalThis.__PRELOADED_STATE__ = {
        mall: {
          currentMallId: state.activeId,
          mallName: state.activeName,
          mallList: state.malls,
        },
      };
      try {
        return fn(arg);
      } finally {
        globalThis.__PRELOADED_STATE__ = previous.__PRELOADED_STATE__;
      }
    },
  };
  return { page, state };
}

const sandboxes = [];
afterEach(() => {
  restoreGlobalWindow();
  while (sandboxes.length > 0) {
    sandboxes.pop().dispose();
  }
});

const ADAPTER_FACTORIES = [
  {
    name: 'live',
    create: (opts = {}) => {
      const { page } = createFakeMallPage({
        activeId: opts.activeId === undefined ? '900001' : opts.activeId,
        activeName: opts.activeName ?? 'Shop A',
        malls: opts.malls ?? [
          { mallId: 900001, mallName: 'Shop A' },
          { mallId: 900002, mallName: 'Shop B' },
        ],
      });
      return {
        port: createLiveMallPort(),
        target: page,
      };
    },
  },
  {
    name: 'fixture',
    create: (opts = {}) => {
      const activeId = opts.activeId === undefined ? '900001' : opts.activeId;
      const activeName = opts.activeName ?? 'Shop A';
      const rawMalls = opts.malls ?? [
        { mallId: 900001, mallName: 'Shop A' },
        { mallId: 900002, mallName: 'Shop B' },
      ];
      const sandbox = createCliSandbox({
        'shops.current.json': activeId != null ? { mallId: activeId, mallName: activeName } : {},
        'shops.list.json': rawMalls,
      });
      sandboxes.push(sandbox);
      return {
        port: createFixtureMallPort({ fixtureStore: new FixtureStore({ fixtureDir: sandbox.fixtureDir }) }),
        target: null,
      };
    },
  },
  {
    name: 'in-memory',
    create: (opts = {}) => ({
      port: createInMemoryMallPort({
        currentMall: (opts.activeId === undefined ? '900001' : opts.activeId) != null
          ? { id: opts.activeId === undefined ? '900001' : opts.activeId, name: opts.activeName ?? 'Shop A' }
          : null,
        malls: opts.malls ?? [
          { mallId: 900001, mallName: 'Shop A' },
          { mallId: 900002, mallName: 'Shop B' },
        ],
      }),
      target: null,
    }),
  },
];

describe.each(ADAPTER_FACTORIES)('MallPort shared contract ($name)', ({ create }) => {
  it('detectCurrentMall and listMalls normalize upstream records into isomorphic shop views', async () => {
    const { port, target } = create();
    const detected = await port.detectCurrentMall(target);
    assert.equal(detected.activeId, '900001');
    assert.equal(detected.activeName, 'Shop A');
    assert.equal(typeof detected.source, 'string');
    assert.deepEqual(detected.malls, [
      { id: '900001', name: 'Shop A', is_current: true },
      { id: '900002', name: 'Shop B', is_current: false },
    ]);

    const malls = await port.listMalls(target);
    assert.deepEqual(malls, [
      { id: '900001', name: 'Shop A', is_current: true },
      { id: '900002', name: 'Shop B', is_current: false },
    ]);

    const listView = toShopListView(malls, detected.activeId);
    assert.deepEqual(listView.items, [
      { mall_id: '900001', name: 'Shop A', is_current: true },
      { mall_id: '900002', name: 'Shop B', is_current: false },
    ]);
  });

  it('switchMall validates strict boolean and mallId format before switching', async () => {
    const { port, target } = create();
    await assert.rejects(
      port.switchMall(target, '900002'),
      { code: 'E_CONFIG_INVALID' },
    );
    await assert.rejects(
      port.switchMall(target, 'non-numeric', { strict: true }),
      { code: 'E_USAGE' },
    );
    await assert.rejects(
      port.switchMall(target, '  ', { strict: false }),
      { code: 'E_USAGE' },
    );
  });

  it('switchMall handles same-mall idempotency and adapter-appropriate cross-mall behavior', async () => {
    const { port, target } = create();
    const same = await port.switchMall(target, '900001', { strict: true });
    assert.equal(same.id, '900001');
    assert.equal(same.name, 'Shop A');

    if (target) {
      await assert.rejects(
        port.switchMall(target, '900002', { strict: true }),
        { code: 'E_MALL_SWITCH_NO_UI' },
      );
      return;
    }

    await assert.rejects(
      port.switchMall(target, '999999', { strict: true }),
      { code: 'E_MALL_NOT_FOUND' },
    );

    const switched = await port.switchMall(target, '900002', { strict: true });
    assert.equal(switched.id, '900002');
    assert.equal(switched.name, 'Shop B');
    assert.equal(typeof switched.source, 'string');

    const after = await port.detectCurrentMall(target);
    assert.equal(after.activeId, '900002');
    assert.deepEqual(await port.listMalls(target), [
      { id: '900001', name: 'Shop A', is_current: false },
      { id: '900002', name: 'Shop B', is_current: true },
    ]);
  });

  it('throws E_MALL_LIST_EMPTY when no shops and no active mall exist', async () => {
    const { port, target } = create({ activeId: null, activeName: '', malls: [] });
    await assert.rejects(port.listMalls(target), { code: 'E_MALL_LIST_EMPTY' });
  });
});

describe('Live & Fixture MallPort boundary behaviors', () => {
  it('falls back to a JSON response for the active mall and detaches the listener', async () => {
    const page = new EventEmitter();
    page.url = () => 'https://mms.pinduoduo.com/home';
    page.context = () => ({ cookies: async () => [] });
    const pending = createLiveMallPort().detectCurrentMall(page);
    await new Promise((resolve) => setImmediate(resolve));
    page.emit('response', {
      headers: () => ({ 'content-type': 'application/json; charset=utf-8' }),
      json: async () => ({ result: { mallId: 900003 } }),
    });
    const detected = await pending;
    assert.equal(detected.activeId, '900003');
    assert.equal(detected.source, 'xhr');
    assert.equal(page.listenerCount('response'), 0);
  });

  it('Live MallPort probes url fallback and rejects cross-mall switch immediately', async () => {
    const port = createLiveMallPort();
    const urlPage = {
      url: () => 'https://mms.pinduoduo.com/orders?mall_id=900003',
      context: () => ({ cookies: async () => [] }),
    };
    const detected = await port.detectCurrentMall(urlPage);
    assert.equal(detected.activeId, '900003');
    assert.equal(detected.source, 'url');

    const hydrated = createFakeMallPage();
    await assert.rejects(
      port.switchMall(hydrated.page, '900002', { strict: true }),
      { code: 'E_MALL_SWITCH_NO_UI' },
    );
  });

  it('Fixture MallPort fails with E_FIXTURE_MISSING when shops fixtures are absent', async () => {
    const sandbox = createCliSandbox();
    sandboxes.push(sandbox);
    const emptyDir = `${sandbox.root}/missing-fixtures`;
    const port = createFixtureMallPort({ fixtureStore: new FixtureStore({ fixtureDir: emptyDir }) });
    await assert.rejects(port.detectCurrentMall(null), { code: 'E_FIXTURE_MISSING' });
    await assert.rejects(port.listMalls(null), { code: 'E_FIXTURE_MISSING' });
  });
});

describe('Live mall-reader & mall-writer page-api and single-mall contracts', () => {
  const fastDiscovery = { attempts: 1, intervalMs: 0 };

  it('detects live mall via POST /janus/api/userinfo and strips all PII fields', async () => {
    const post = vi.fn(async () => ({
      success: true,
      errorCode: 0,
      result: {
        id: 100088,
        username: 'secret_owner_user',
        mobile: '13800138000',
        company_phone: '021-55556666',
        company_address: 'Secret Street No. 1',
        refund_address: 'Secret Warehouse No. 2',
        logo: 'https://img.example.com/private-logo.png',
        mall_id: 445301049,
        mall: {
          id: 445301049,
          mall_id: 445301049,
          mall_name: '绘梦童坊',
          logo: 'https://img.example.com/private-mall-logo.png',
        },
      },
    }));
    const get = vi.fn();
    installWebpackPageApiWindow(createMockPageApiClient({ post, get }));

    const page = {
      url: () => 'https://mms.pinduoduo.com/home/',
      context: () => ({ cookies: async () => [] }),
      evaluate: (fn, arg) => fn(arg),
    };

    const detected = await detectLiveMallContext(page, { pageApiDiscovery: fastDiscovery });
    assert.deepEqual(detected, {
      activeId: '445301049',
      activeName: '绘梦童坊',
      malls: [{ id: '445301049', name: '绘梦童坊', is_current: true }],
      source: 'page-api',
    });
    assert.deepEqual(post.mock.calls, [['/janus/api/userinfo', {}]]);
    assert.equal(get.mock.calls.length, 0);

    const current = await currentLiveMall(page, { pageApiDiscovery: fastDiscovery });
    assert.deepEqual(current, { id: '445301049', name: '绘梦童坊', source: 'page-api' });

    const malls = await listMalls(page, { pageApiDiscovery: fastDiscovery });
    assert.deepEqual(malls, [{ id: '445301049', name: '绘梦童坊', is_current: true }]);

    const serialized = JSON.stringify({ detected, current, malls });
    for (const pii of [
      '13800138000',
      '021-55556666',
      'Secret Street No. 1',
      'Secret Warehouse No. 2',
      'private-logo.png',
      'private-mall-logo.png',
      'secret_owner_user',
      '100088',
    ]) {
      assert.equal(serialized.includes(pii), false, `expected PII "${pii}" to be stripped`);
    }
  });

  it('falls back to GET /earth/api/mallInfo/commonMallInfo when userinfo fails and keeps PII stripped', async () => {
    const post = vi.fn(async () => {
      const err = new Error('userinfo rejected');
      err.errorCode = 40005;
      err.errorMsg = 'denied for 13800138000';
      throw err;
    });
    const get = vi.fn(async () => ({
      mall_id: 445301049,
      mall_name: '绘梦童坊',
      company_phone: '021-88889999',
      company_address: 'Hidden Fallback Address',
      refund_address: 'Hidden Refund Address',
      logo: 'https://img.example.com/fallback-logo.png',
    }));
    installWebpackPageApiWindow(createMockPageApiClient({ post, get }));

    const page = {
      url: () => 'https://mms.pinduoduo.com/home/',
      context: () => ({ cookies: async () => [] }),
      evaluate: (fn, arg) => fn(arg),
    };

    const detected = await detectLiveMallContext(page, { pageApiDiscovery: fastDiscovery });
    assert.deepEqual(detected, {
      activeId: '445301049',
      activeName: '绘梦童坊',
      malls: [{ id: '445301049', name: '绘梦童坊', is_current: true }],
      source: 'page-api',
    });
    assert.deepEqual(post.mock.calls, [['/janus/api/userinfo', {}]]);
    assert.deepEqual(get.mock.calls, [['/earth/api/mallInfo/commonMallInfo']]);

    const serialized = JSON.stringify(detected);
    for (const pii of ['13800138000', '021-88889999', 'Hidden Fallback Address', 'Hidden Refund Address', 'fallback-logo.png']) {
      assert.equal(serialized.includes(pii), false, `expected PII "${pii}" to be stripped`);
    }
  });

  it('avoids PII in errors when both userinfo and commonMallInfo fail', async () => {
    const page = {
      url: () => 'https://mms.pinduoduo.com/home/',
      context: () => ({ cookies: async () => [] }),
      evaluate: (fn, arg) => fn(arg),
    };

    const failingPost = vi.fn(async () => {
      const err = new Error('fail');
      err.errorCode = 50001;
      err.errorMsg = 'mobile=13900139000 address=SecretRoad';
      throw err;
    });
    const failingGet = vi.fn(async () => {
      const err = new Error('fail');
      err.errorCode = 50002;
      err.errorMsg = 'company_address=SecretRoad2';
      throw err;
    });
    installWebpackPageApiWindow(createMockPageApiClient({ post: failingPost, get: failingGet }));

    await assert.rejects(
      currentLiveMall(page, { pageApiDiscovery: fastDiscovery }),
      (err) => {
        assert.equal(err.code, 'E_MALL_CONTEXT_MISSING');
        const text = JSON.stringify({ message: err.message, hint: err.hint, detail: err.detail });
        assert.equal(text.includes('13900139000'), false);
        assert.equal(text.includes('SecretRoad'), false);
        return true;
      },
    );
  });

  it('uses zero-RTT state when both mall_id and mall_name are hydrated without calling page-api', async () => {
    const post = vi.fn();
    const get = vi.fn();
    installWebpackPageApiWindow(createMockPageApiClient({ post, get }));

    const page = {
      url: () => 'https://mms.pinduoduo.com/home/',
      context: () => ({ cookies: async () => [] }),
      evaluate(fn, arg) {
        const previous = globalThis.__mms;
        globalThis.__mms = {
          user: { userInfo: { _userInfo: { mall_id: 445301049, mall: { mall_name: '绘梦童坊' } } } },
        };
        try {
          return fn(arg);
        } finally {
          globalThis.__mms = previous;
        }
      },
    };

    const detected = await detectLiveMallContext(page, { pageApiDiscovery: fastDiscovery });
    assert.equal(detected.activeId, '445301049');
    assert.equal(detected.activeName, '绘梦童坊');
    assert.equal(detected.source, 'state');
    assert.equal(post.mock.calls.length, 0);
    assert.equal(get.mock.calls.length, 0);
  });

  it('switchTo keeps idempotent fast-path and fails fast on real single-mall page-api sessions without DOM clicking', async () => {
    const post = vi.fn(async () => ({
      success: true,
      errorCode: 0,
      result: { mall_id: 445301049, mall: { mall_name: '绘梦童坊' } },
    }));
    installWebpackPageApiWindow(createMockPageApiClient({ post }));

    const locatorSpy = vi.fn(() => {
      throw new Error('locator must not be touched for page-api single-mall sessions');
    });
    const page = {
      url: () => 'https://mms.pinduoduo.com/home/',
      context: () => ({ cookies: async () => [] }),
      evaluate: (fn, arg) => fn(arg),
      locator: locatorSpy,
    };

    const same = await switchTo(page, '445301049', { strict: true, pageApiDiscovery: fastDiscovery });
    assert.deepEqual(same, { id: '445301049', name: '绘梦童坊', source: 'page-api' });
    assert.equal(locatorSpy.mock.calls.length, 0);

    const startedAt = Date.now();
    await assert.rejects(
      switchTo(page, '900002', { strict: true, pageApiDiscovery: fastDiscovery }),
      (err) => {
        assert.equal(err.code, 'E_MALL_SWITCH_NO_UI');
        assert.match(err.hint, /--account <slug>/);
        assert.match(err.hint, /pdd accounts use <slug>/);
        assert.match(err.hint, /pdd login/);
        return true;
      },
    );
    assert.ok(Date.now() - startedAt < 500, 'page-api cross-mall switch must fail fast');
    assert.equal(locatorSpy.mock.calls.length, 0);
  });
});
