import { afterEach, describe, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { ExitCodes } from '../../src/infra/errors.js';
import { executePageApiRequest } from '../../src/adapter/page-api-client.js';

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');

function installWebpackChunkWindow(client) {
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
    value: { webpackChunk_test: runtime },
    configurable: true,
    writable: true,
  });
}

function fakePage() {
  return {
    evaluate(fn, arg) {
      return fn(arg);
    },
  };
}

afterEach(() => {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
  } else {
    delete globalThis.window;
  }
});

describe('executePageApiRequest', () => {
  it('dispatches GET requests via client.get and POST requests via client.post', async () => {
    const get = vi.fn(async () => ({ unreply_num: 2 }));
    const post = vi.fn(async () => ({ success: true, errorCode: 1000000, result: { total: 24, list: [] } }));
    const client = {
      fetch: vi.fn(),
      get,
      post,
      put: vi.fn(),
      del: vi.fn(),
      redirectToLogin: vi.fn(),
    };
    installWebpackChunkWindow(client);

    const getRes = await executePageApiRequest(fakePage(), {
      apiUrl: '/chats/cs/unreplyUser/count',
      method: 'GET',
      payload: {},
    });
    assert.equal(getRes.status, 200);
    assert.deepEqual(getRes.raw, { success: true, errorCode: 0, result: { unreply_num: 2 } });
    assert.deepEqual(get.mock.calls, [['/chats/cs/unreplyUser/count']]);
    assert.equal(post.mock.calls.length, 0);

    const postRes = await executePageApiRequest(fakePage(), {
      apiUrl: '/desert/stat/getMallHourConsultData',
      method: 'Post',
      payload: { startDate: '2026-11-22', endDate: '2026-11-22' },
    });
    assert.equal(postRes.status, 200);
    assert.deepEqual(postRes.raw, { success: true, errorCode: 1000000, result: { total: 24, list: [] } });
    assert.deepEqual(post.mock.calls, [
      ['/desert/stat/getMallHourConsultData', { startDate: '2026-11-22', endDate: '2026-11-22' }],
    ]);
  });

  it('maps GET business rejections cleanly and reports missing runtime when absent', async () => {
    const client = {
      fetch: vi.fn(),
      get: vi.fn(async () => {
        const err = new Error('rejected');
        err.errorCode = 40002;
        err.errorMsg = '请求失败';
        throw err;
      }),
      post: vi.fn(),
      put: vi.fn(),
      del: vi.fn(),
      redirectToLogin: vi.fn(),
    };
    installWebpackChunkWindow(client);

    const rejected = await executePageApiRequest(fakePage(), {
      apiUrl: '/desert/stat/mallServiceRealTimeData',
      method: 'GET',
      payload: {},
    });
    assert.deepEqual(rejected, {
      status: 200,
      raw: { success: false, errorCode: 40002, errorMsg: '请求失败' },
    });

    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });
    const unavailable = await executePageApiRequest(fakePage(), {
      apiUrl: '/desert/stat/mallServiceRealTimeData',
      method: 'GET',
      payload: {},
      discovery: { attempts: 1, intervalMs: 0 },
    });
    assert.deepEqual(unavailable, {
      status: null,
      raw: null,
      unavailable: true,
      reason: 'runtime-not-found',
    });
  });

  it('rejects unsupported methods and non-empty or non-plain GET payloads with E_USAGE before page evaluation', async () => {
    const evaluate = vi.fn();
    const page = { evaluate };
    for (const badMethod of ['DELETE', 123]) {
      await assert.rejects(
        executePageApiRequest(page, { apiUrl: '/desert/stat/mallServiceRealTimeData', method: badMethod, payload: {} }),
        { code: 'E_USAGE', exitCode: ExitCodes.USAGE },
      );
    }
    const invalidGetPayloads = [
      { foo: 1 },
      Object.defineProperty({}, 'page', { value: 2, enumerable: false }),
      Object.defineProperty({}, Symbol('k'), { value: 1, enumerable: false }),
      new URLSearchParams({ page: '2' }),
      new URLSearchParams(),
      new Map([['page', '2']]),
      [1],
      'x',
    ];
    for (const payload of invalidGetPayloads) {
      await assert.rejects(
        executePageApiRequest(page, { apiUrl: '/desert/stat/mallServiceRealTimeData', method: 'GET', payload }),
        { code: 'E_USAGE', exitCode: ExitCodes.USAGE },
      );
    }
    assert.equal(evaluate.mock.calls.length, 0);

    const get = vi.fn(async () => ({ ok: 1 }));
    installWebpackChunkWindow({ fetch: vi.fn(), get, post: vi.fn(), put: vi.fn(), del: vi.fn(), redirectToLogin: vi.fn() });
    for (const payload of [undefined, null, {}, Object.create(null)]) {
      const res = await executePageApiRequest(fakePage(), { apiUrl: '/desert/test', method: 'GET', payload });
      assert.deepEqual(res.raw, { success: true, errorCode: 0, result: { ok: 1 } });
    }
    assert.deepEqual(get.mock.calls, [
      ['/desert/test'], ['/desert/test'], ['/desert/test'], ['/desert/test'],
    ]);
  });

  it('caches the discovered client non-enumerably on window and invalidates on transport error', async () => {
    let pushCount = 0;
    const post = vi.fn(async () => ({ ok: true }));
    const firstClient = {
      fetch: vi.fn(), get: vi.fn(), post, put: vi.fn(), del: vi.fn(), redirectToLogin: vi.fn(),
    };
    const secondClient = {
      fetch: vi.fn(), get: vi.fn(), post: vi.fn(async () => ({ ok: 'recovered' })),
      put: vi.fn(), del: vi.fn(), redirectToLogin: vi.fn(),
    };
    let activeClient = firstClient;
    const runtime = [];
    runtime.push = (entry) => {
      pushCount += 1;
      const callback = entry[2];
      if (typeof callback === 'function') callback({ c: { reqMod: { exports: activeClient } }, m: {} });
    };
    Object.defineProperty(globalThis, 'window', {
      value: { webpackChunk_cache: runtime },
      configurable: true,
      writable: true,
    });

    await executePageApiRequest(fakePage(), { apiUrl: '/api/one', payload: {} });
    await executePageApiRequest(fakePage(), { apiUrl: '/api/two', payload: {} });
    assert.equal(pushCount, 1);
    assert.deepEqual(Object.keys(globalThis.window), ['webpackChunk_cache']);

    post.mockRejectedValueOnce(new Error('socket closed'));
    const failed = await executePageApiRequest(fakePage(), { apiUrl: '/api/three', payload: {} });
    assert.equal(failed.transportError, true);

    activeClient = secondClient;
    const recovered = await executePageApiRequest(fakePage(), { apiUrl: '/api/four', payload: {} });
    assert.equal(pushCount, 2);
    assert.deepEqual(recovered.raw, { success: true, errorCode: 0, result: { ok: 'recovered' } });
  });

  it('captures webpack4 runtime via webpackJsonp probe and cleans probe entries', async () => {
    const post = vi.fn(async () => ({ success: true, errorCode: 0, result: { ok: 4 } }));
    const client = {
      fetch: vi.fn(), get: vi.fn(), post, put: vi.fn(), del: vi.fn(), redirectToLogin: vi.fn(),
    };
    const webpackRequire = {
      c: { reqMod: { exports: client } },
      m: {},
    };
    const runtime = [];
    runtime.push = (entry) => {
      const modules = entry[1];
      const execIds = entry[2][0];
      Object.assign(webpackRequire.m, modules);
      for (const id of execIds) {
        webpackRequire.c[id] = { exports: {} };
        modules[id](webpackRequire.c[id], webpackRequire.c[id].exports, webpackRequire);
      }
    };
    Object.defineProperty(globalThis, 'window', {
      value: { webpackJsonp_test: runtime },
      configurable: true,
      writable: true,
    });

    const res = await executePageApiRequest(fakePage(), { apiUrl: '/api/wp4', payload: { a: 1 } });
    assert.deepEqual(res, { status: 200, raw: { success: true, errorCode: 0, result: { ok: 4 } } });
    assert.deepEqual(Object.keys(webpackRequire.c), ['reqMod']);
    assert.deepEqual(Object.keys(webpackRequire.m), []);
  });

  it('discovers client by scanning webpack module factories while skipping unrelated and throwing factories', async () => {
    const post = vi.fn(async () => ({ fromFactory: true }));
    const client = {
      fetch: vi.fn(), get: vi.fn(), post, put: vi.fn(), del: vi.fn(), redirectToLogin: vi.fn(),
    };
    function unrelatedFactory() {
      return { unrelated: true };
    }
    function throwingFactory() {
      void 'redirectToLogin Anti-Content';
      throw new Error('boom');
    }
    function clientFactory() {
      void 'redirectToLogin Anti-Content';
      return client;
    }
    const webpackRequire = Object.assign((id) => webpackRequire.m[id](), {
      c: {},
      m: { unrelated: unrelatedFactory, broken: throwingFactory, req: clientFactory },
    });
    const runtime = [];
    runtime.push = (entry) => {
      const callback = entry[2];
      if (typeof callback === 'function') callback(webpackRequire);
    };
    Object.defineProperty(globalThis, 'window', {
      value: { webpackChunk_scan: runtime },
      configurable: true,
      writable: true,
    });

    const res = await executePageApiRequest(fakePage(), {
      apiUrl: '/api/factory',
      payload: {},
      discovery: { attempts: 1, intervalMs: 0 },
    });
    assert.deepEqual(res, { status: 200, raw: { success: true, errorCode: 0, result: { fromFactory: true } } });
  });

  it('reports client-not-found and runtime-shape-mismatch accurately', async () => {
    const emptyRuntime = [];
    emptyRuntime.push = (entry) => {
      entry[2]?.({ c: {}, m: {} });
    };
    Object.defineProperty(globalThis, 'window', {
      value: { webpackChunk_empty: emptyRuntime },
      configurable: true,
      writable: true,
    });
    const missingClient = await executePageApiRequest(fakePage(), {
      apiUrl: '/api/missing',
      payload: {},
      discovery: { attempts: 2, intervalMs: 0 },
    });
    assert.equal(missingClient.reason, 'client-not-found');

    const throwingRuntime = [];
    throwingRuntime.push = () => {
      throw new Error('unexpected runtime shape');
    };
    Object.defineProperty(globalThis, 'window', {
      value: { webpackChunk_bad: throwingRuntime },
      configurable: true,
      writable: true,
    });
    const mismatch = await executePageApiRequest(fakePage(), {
      apiUrl: '/api/mismatch',
      payload: {},
      discovery: { attempts: 1, intervalMs: 0 },
    });
    assert.equal(mismatch.reason, 'runtime-shape-mismatch');
  });

  it('imports command runtime cleanly under --disallow-code-generation-from-strings', () => {
    execFileSync(
      process.execPath,
      ['--disallow-code-generation-from-strings', '--input-type=module', '-e', "await import('./src/runtime/command-runtime.js');"],
      { cwd: process.cwd(), stdio: 'pipe' },
    );
  });
});
