import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { ExitCodes } from '../../src/infra/errors.js';
import { executePageApiRequest } from '../../src/adapter/page-api-client.js';
import { executeYingxiaoApiRequest } from '../../src/adapter/yingxiao-api-client.js';

vi.mock('../../src/adapter/page-api-client.js', async (importOriginal) => ({
  ...(await importOriginal()),
  executePageApiRequest: vi.fn(),
}));

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');

function installAntiWindow({
  modId = 'fbeZ',
  token = '0ap_synthetic_anti_content_token_value',
  asyncPack = true,
  cachedModules = {},
} = {}) {
  let ctorCalls = 0;
  function AntiCtor(opts) {
    ctorCalls += 1;
    this.serverTime = opts?.serverTime;
    if (asyncPack) {
      this.messagePack = async () => `${token}_${ctorCalls}`;
    } else {
      this.messagePackSync = () => `${token}_${ctorCalls}`;
    }
  }
  const clientFactory = new Function(
    'r',
    `/* redirectToLogin Anti-Content messagePack */ return r.t.bind(null,"${modId}",7);`,
  );

  const webpackRequire = Object.assign((id) => {
    if (id === modId) return { default: AntiCtor };
    throw new Error(`unexpected module ${id}`);
  }, {
    c: cachedModules,
    m: { clientMod: clientFactory },
  });

  const runtime = [];
  runtime.push = (entry) => {
    const callback = entry[2];
    if (typeof callback === 'function') callback(webpackRequire);
  };
  Object.defineProperty(globalThis, 'window', {
    value: { webpackChunk_mms: runtime },
    configurable: true,
    writable: true,
  });
  return { getCtorCalls: () => ctorCalls };
}

function makeFakePage(postFn = vi.fn()) {
  const context = {
    request: {
      post: postFn,
      get: vi.fn(),
    },
  };
  return {
    context: () => context,
    evaluate(fn, arg) {
      return fn(arg);
    },
  };
}

beforeEach(() => {
  executePageApiRequest.mockReset();
});

afterEach(() => {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
  } else {
    delete globalThis.window;
  }
});

describe('executeYingxiaoApiRequest', () => {
  it('exchanges accessToken once per (context, mallId), caches anti-content constructor non-enumerably, and sends direct POST', async () => {
    const { getCtorCalls } = installAntiWindow();
    executePageApiRequest.mockResolvedValue({
      status: 200,
      raw: { success: true, errorCode: 0, result: { accessToken: 'SYN-ACCESS-TOKEN' } },
    });
    const post = vi.fn()
      .mockResolvedValueOnce({ status: () => 200, json: async () => ({ success: true, errorCode: 1000, result: true }) })
      .mockResolvedValueOnce({ status: () => 200, json: async () => ({ success: true, errorCode: 1000, result: { entityReportList: [], totalSumReport: {} } }) })
      .mockResolvedValueOnce({ status: () => 200, json: async () => ({ success: true, errorCode: 1000, result: { adInfos: [], totalAdNum: 0 } }) });
    const page = makeFakePage(post);

    const first = await executeYingxiaoApiRequest(page, {
      apiUrl: '/mms-gateway/poseidon/api/report/queryEntityReport',
      payload: { entityId: '900001', queryRange: { pageNumber: 1, pageSize: 100 } },
      mallId: '900001',
    });
    assert.equal(first.status, 200);
    assert.equal(first.raw.success, true);

    const second = await executeYingxiaoApiRequest(page, {
      apiUrl: '/mms-gateway/venus/api/goods/promotion/v3/list',
      payload: { scenesMode: 1 },
      mallId: '900001',
    });
    assert.equal(second.status, 200);
    assert.equal(getCtorCalls(), 2);
    assert.deepEqual(Object.keys(globalThis.window), ['webpackChunk_mms']);
    assert.equal(executePageApiRequest.mock.calls.length, 1);
    assert.equal(executePageApiRequest.mock.calls[0][1].apiUrl, '/janus/api/subSystem/generateAccessToken');
    assert.equal(post.mock.calls.length, 3);

    assert.equal(post.mock.calls[0][0], 'https://yingxiao.pinduoduo.com/mms-gateway/user/getToken');
    assert.deepEqual(post.mock.calls[0][1].data, { accessToken: 'SYN-ACCESS-TOKEN', subSystemId: 7 });
    assert.equal(post.mock.calls[0][1].headers.Origin, 'https://yingxiao.pinduoduo.com');
    assert.equal(post.mock.calls[0][1].headers.Referer, 'https://yingxiao.pinduoduo.com/goods/report/promotion/overView');

    const poseidonCall = post.mock.calls[1];
    const venusCall = post.mock.calls[2];
    assert.equal(poseidonCall[0], 'https://yingxiao.pinduoduo.com/mms-gateway/poseidon/api/report/queryEntityReport');
    assert.equal(poseidonCall[1].headers['anti-content'], poseidonCall[1].data.crawlerInfo);
    assert.notEqual(poseidonCall[1].headers['anti-content'], venusCall[1].headers['anti-content']);
    assert.equal(poseidonCall[1].data.entityId, '900001');
    assert.equal(poseidonCall[1].data.queryRange.pageSize, 100);
  });

  it('reports runtime-not-found when no webpack runtime is present', async () => {
    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });
    executePageApiRequest.mockResolvedValue({
      status: 200,
      raw: { success: true, errorCode: 0, result: { accessToken: 'SYN-ACCESS-TOKEN' } },
    });
    const post = vi.fn().mockResolvedValueOnce({
      status: () => 200,
      json: async () => ({ success: true, errorCode: 1000, result: true }),
    });

    const res = await executeYingxiaoApiRequest(makeFakePage(post), {
      apiUrl: '/mms-gateway/test',
      payload: {},
      discovery: { attempts: 1, intervalMs: 0 },
    });
    assert.deepEqual(res, { status: null, raw: null, unavailable: true, reason: 'runtime-not-found' });
  });

  it('prefers the constructor referenced by the request client over unrelated cached messagePack modules', async () => {
    function DecoyCtor() {}
    DecoyCtor.prototype.messagePack = async () => 'wrong_cached_token';
    installAntiWindow({
      token: '0ap_hinted_client_token',
      cachedModules: { decoy: { exports: DecoyCtor } },
    });
    executePageApiRequest.mockResolvedValue({
      status: 200,
      raw: { success: true, errorCode: 0, result: { accessToken: 'SYN-ACCESS-TOKEN' } },
    });
    const post = vi.fn()
      .mockResolvedValueOnce({ status: () => 200, json: async () => ({ success: true, errorCode: 1000, result: true }) })
      .mockResolvedValueOnce({ status: () => 200, json: async () => ({ success: true, result: { ok: true } }) });

    const res = await executeYingxiaoApiRequest(makeFakePage(post), {
      apiUrl: '/mms-gateway/test',
      payload: {},
      mallId: '900001',
    });
    assert.equal(res.status, 200);
    assert.equal(post.mock.calls[1][1].headers['anti-content'], '0ap_hinted_client_token_1');
  });

  it('re-exchanges token on mallId switch and invalidates cached session on 401/54001', async () => {
    installAntiWindow({ asyncPack: false });
    executePageApiRequest.mockResolvedValue({
      status: 200,
      raw: { success: true, errorCode: 0, result: { accessToken: 'SYN-TOKEN' } },
    });
    const post = vi.fn()
      .mockResolvedValueOnce({ status: () => 200, json: async () => ({ success: true, errorCode: 1000, result: true }) })
      .mockResolvedValueOnce({ status: () => 200, json: async () => ({ error_code: 54001, result: { verifyAuthToken: 'v' } }) })
      .mockResolvedValueOnce({ status: () => 200, json: async () => ({ success: true, errorCode: 1000, result: true }) })
      .mockResolvedValueOnce({ status: () => 200, json: async () => ({ success: true, result: { ok: 1 } }) })
      .mockResolvedValueOnce({ status: () => 200, json: async () => ({ success: true, errorCode: 1000, result: true }) })
      .mockResolvedValueOnce({ status: () => 200, json: async () => ({ success: true, result: { ok: 2 } }) });
    const page = makeFakePage(post);

    const blocked = await executeYingxiaoApiRequest(page, { apiUrl: '/mms-gateway/test', payload: {}, mallId: '100' });
    assert.equal(blocked.raw.error_code, 54001);

    const recovered = await executeYingxiaoApiRequest(page, { apiUrl: '/mms-gateway/test', payload: {}, mallId: '100' });
    assert.equal(recovered.raw.result.ok, 1);

    const switched = await executeYingxiaoApiRequest(page, { apiUrl: '/mms-gateway/test', payload: {}, mallId: '200' });
    assert.equal(switched.raw.result.ok, 2);

    assert.equal(executePageApiRequest.mock.calls.length, 3);
  });

  it('rejects unsupported methods/GET payloads and reports missing request context cleanly', async () => {
    await assert.rejects(
      executeYingxiaoApiRequest(makeFakePage(), { apiUrl: '/mms-gateway/test', method: 'DELETE', payload: {} }),
      { code: 'E_USAGE', exitCode: ExitCodes.USAGE },
    );
    await assert.rejects(
      executeYingxiaoApiRequest(makeFakePage(), { apiUrl: '/mms-gateway/test', method: 'GET', payload: { a: 1 } }),
      { code: 'E_USAGE', exitCode: ExitCodes.USAGE },
    );
    const unavailable = await executeYingxiaoApiRequest({ evaluate: vi.fn() }, { apiUrl: '/mms-gateway/test', payload: {} });
    assert.deepEqual(unavailable, {
      status: null,
      raw: null,
      unavailable: true,
      reason: 'request-context-unavailable',
    });
  });
});
