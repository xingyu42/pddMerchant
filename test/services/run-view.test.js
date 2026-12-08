import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  RUN_RESULT_ITEM_FIELDS,
  RUN_SUMMARY_FIELDS,
  RUN_VIEW_FIELDS,
  toRunResultItem,
  toRunView,
} from '../../src/services/views/run.js';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
import { buildEnvelope } from '../../src/infra/output.js';
import { assertDataContractV2 } from '../helpers/data-contract.js';
import { assertEnvelopeShape } from '../helpers/envelope-assertions.js';

function toTestRunEnvelope(rawItems, { total, mallId, meta = {}, debugOptions } = {}) {
  const view = toRunView(rawItems, { total, mallId });
  return buildEnvelope(
    {
      ok: view.ok,
      command: 'run',
      data: view.data,
      error: view.error,
      meta: {
        ...meta,
        exit_code: view.exitCode,
        xhr_count: view.xhrCount,
      },
    },
    debugOptions,
  );
}

describe('run v2 view and envelope aggregation', () => {
  it('builds a v2-compliant all-success envelope preserving input order and exact 9-key result items', () => {
    const items = [
      toRunResultItem({
        id: 'orders.list',
        command: 'orders.list',
        result: {
          data: { headline: ['共 1 单'], items: [{ order_sn: 'ORD-1' }], total: 1, mall_id: '900001' },
          meta: { xhr_count: 1 },
          warnings: ['w_one'],
        },
        latencyMs: 420,
      }),
      toRunResultItem({
        id: 'goods.list',
        command: 'goods.list',
        result: { headline: ['共 2 件商品'], items: [{ goods_id: '101' }], total: 2, mall_id: '900001' },
        xhrCount: 2,
        warnings: ['w_two'],
        latencyMs: 315,
      }),
    ];

    const envelope = toTestRunEnvelope(items, {
      mallId: '900001',
      meta: { latency_ms: 800, correlation_id: 'corr-run-1', warnings: ['top_warn'] },
    });

    assertEnvelopeShape(envelope, { ok: true, command: 'run', exitCode: 0, hasData: true, hasError: false });
    assert.equal(envelope.meta.xhr_count, 3);
    assert.deepEqual(envelope.meta.warnings, ['top_warn']);
    assert.deepEqual(envelope.data.headline, ['批量执行完成：共 2 项，成功 2 项，失败 0 项']);
    assert.deepEqual(envelope.data.summary, { total: 2, attempted: 2, succeeded: 2, failed: 0 });
    assert.equal(envelope.data.mall_id, '900001');
    assert.deepEqual(envelope.data.results.map((entry) => entry.id), ['orders.list', 'goods.list']);
    assert.deepEqual(envelope.data.results[0].warnings, ['w_one']);
    assert.equal(envelope.data.results[0].latency_ms, 420);
    assert.equal(envelope.data.results[0].xhr_count, 1);
    assert.equal(envelope.data.results[1].xhr_count, 2);

    assertDataContractV2(envelope.data, {
      entityFields: {
        '': RUN_VIEW_FIELDS,
        'results[]': RUN_RESULT_ITEM_FIELDS,
        summary: RUN_SUMMARY_FIELDS,
      },
    });
  });

  it('preserves full data and returns E_PARTIAL with exit code 7 on mixed success and failure', () => {
    const netErr = new PddCliError({
      code: 'E_NETWORK',
      message: 'request timeout',
      hint: 'retry later',
      exitCode: ExitCodes.NETWORK,
    });
    const items = [
      toRunResultItem({
        id: 'orders.list',
        command: 'orders.list',
        result: { data: { headline: ['共 1 单'], items: [], total: 1 }, meta: { xhr_count: 1 } },
        latencyMs: 120,
      }),
      toRunResultItem({
        id: 'goods.list',
        command: 'goods.list',
        error: netErr,
        xhrCount: 2,
        latencyMs: 250,
      }),
    ];

    const envelope = toTestRunEnvelope(items, { mallId: '900001', meta: { latency_ms: 400 } });

    assertEnvelopeShape(envelope, { ok: false, command: 'run', exitCode: ExitCodes.PARTIAL, hasData: true, hasError: true });
    assert.equal(envelope.error.code, 'E_PARTIAL');
    assert.equal(envelope.meta.xhr_count, 3);
    assert.deepEqual(envelope.data.summary, { total: 2, attempted: 2, succeeded: 1, failed: 1 });
    assert.equal(envelope.data.results[0].ok, true);
    assert.equal(envelope.data.results[0].error, null);
    assert.deepEqual(envelope.data.results[0].data, { headline: ['共 1 单'], items: [], total: 1 });
    assert.equal(envelope.data.results[1].ok, false);
    assert.equal(envelope.data.results[1].exit_code, ExitCodes.NETWORK);
    assert.equal(envelope.data.results[1].data, null);
    assert.equal(envelope.data.results[1].error.code, 'E_NETWORK');
    for (const item of envelope.data.results) {
      assert.deepEqual(Object.keys(item).sort(), [...RUN_RESULT_ITEM_FIELDS].sort());
    }
  });

  it('maps non-throwing goods.update.batch meta.exit_code 7 and 6 while preserving sub-query data', () => {
    const partialBatchItem = toRunResultItem({
      id: 'goods.update.batch',
      command: 'goods.update.batch',
      result: {
        data: { headline: ['成功 1 项，失败 1 项'], succeeded: 1, failed: 1, results: [] },
        meta: { xhr_count: 2, exit_code: ExitCodes.PARTIAL },
      },
      latencyMs: 300,
    });

    assert.equal(partialBatchItem.ok, false);
    assert.equal(partialBatchItem.exit_code, ExitCodes.PARTIAL);
    assert.equal(partialBatchItem.error.code, 'E_PARTIAL');
    assert.deepEqual(partialBatchItem.data, { headline: ['成功 1 项，失败 1 项'], succeeded: 1, failed: 1, results: [] });
    assert.deepEqual(Object.keys(partialBatchItem).sort(), [...RUN_RESULT_ITEM_FIELDS].sort());

    const singlePartialEnvelope = toTestRunEnvelope([partialBatchItem], { mallId: '900001' });
    assertEnvelopeShape(singlePartialEnvelope, {
      ok: false,
      command: 'run',
      exitCode: ExitCodes.PARTIAL,
      hasData: true,
      hasError: true,
    });
    assert.equal(singlePartialEnvelope.error.code, 'E_PARTIAL');

    const bizFailItem = toRunResultItem({
      id: 'goods.update.batch',
      command: 'goods.update.batch',
      result: {
        data: { headline: ['成功 0 项，失败 2 项'], succeeded: 0, failed: 2, results: [] },
        meta: { xhr_count: 2, exit_code: ExitCodes.BUSINESS },
      },
      latencyMs: 280,
    });

    assert.equal(bizFailItem.ok, false);
    assert.equal(bizFailItem.exit_code, ExitCodes.BUSINESS);
    assert.equal(bizFailItem.error.code, 'E_BUSINESS');
    assert.deepEqual(bizFailItem.data, { headline: ['成功 0 项，失败 2 项'], succeeded: 0, failed: 2, results: [] });

    const singleBizEnvelope = toTestRunEnvelope([bizFailItem], { mallId: '900001' });
    assertEnvelopeShape(singleBizEnvelope, {
      ok: false,
      command: 'run',
      exitCode: ExitCodes.BUSINESS,
      hasData: true,
      hasError: true,
    });
    assert.equal(singleBizEnvelope.error.code, 'E_RUN_ALL_FAILED');
  });

  it('aggregates all-failed exit codes by the shared SEVERITY table and handles partial precedence', () => {
    const makeErrItem = (id, code, exitCode) => toRunResultItem({
      id,
      command: 'orders.list',
      error: new PddCliError({ code, message: code, exitCode }),
    });

    const rateVsBiz = toRunView([
      makeErrItem('q1', 'E_BUSINESS', ExitCodes.BUSINESS),
      makeErrItem('q2', 'E_RATE_LIMIT', ExitCodes.RATE_LIMIT),
    ]);
    assert.equal(rateVsBiz.ok, false);
    assert.equal(rateVsBiz.error.code, 'E_RUN_ALL_FAILED');
    assert.equal(rateVsBiz.exitCode, ExitCodes.RATE_LIMIT);

    const authVsNet = toRunView([
      makeErrItem('q1', 'E_NETWORK', ExitCodes.NETWORK),
      makeErrItem('q2', 'E_AUTH_EXPIRED', ExitCodes.AUTH),
    ]);
    assert.equal(authVsNet.exitCode, ExitCodes.AUTH);
    assert.equal(authVsNet.error.code, 'E_RUN_ALL_FAILED');

    const generalVsUsage = toRunView([
      makeErrItem('q1', 'E_USAGE', ExitCodes.USAGE),
      makeErrItem('q2', 'E_GENERAL', ExitCodes.GENERAL),
    ]);
    assert.equal(generalVsUsage.exitCode, ExitCodes.GENERAL);

    const partialVsAuth = toRunView([
      toRunResultItem({
        id: 'q1',
        command: 'goods.update.batch',
        result: { data: { headline: ['部分失败'] }, meta: { exit_code: ExitCodes.PARTIAL, xhr_count: 1 } },
      }),
      makeErrItem('q2', 'E_AUTH_EXPIRED', ExitCodes.AUTH),
    ]);
    assert.equal(partialVsAuth.exitCode, ExitCodes.PARTIAL);
    assert.equal(partialVsAuth.error.code, 'E_PARTIAL');
  });

  it('handles interrupted plans when attempted < total and strips raw fields with debugRaw capture', () => {
    const partialInterrupted = toRunView([
      toRunResultItem({
        id: 'q1',
        command: 'orders.list',
        result: { headline: ['ok'], raw: { secret: 'hide' } },
      }),
    ], { total: 3, mallId: null });
    assert.equal(partialInterrupted.ok, false);
    assert.equal(partialInterrupted.exitCode, ExitCodes.PARTIAL);
    assert.equal(partialInterrupted.error.code, 'E_PARTIAL');
    assert.deepEqual(partialInterrupted.data.summary, { total: 3, attempted: 1, succeeded: 1, failed: 0 });
    assert.equal(partialInterrupted.data.mall_id, null);

    const zeroAttempted = toRunView([], { total: 2 });
    assert.equal(zeroAttempted.ok, false);
    assert.equal(zeroAttempted.exitCode, ExitCodes.GENERAL);
    assert.equal(zeroAttempted.error.code, 'E_RUN_ALL_FAILED');

    const rawPayloads = [];
    const envelope = toTestRunEnvelope(
      [
        toRunResultItem({
          id: 'q1',
          command: 'orders.list',
          result: { headline: ['ok'], raw: { upstream: 1 } },
        }),
      ],
      {
        mallId: '900001',
        meta: { correlation_id: 'corr-raw' },
        debugOptions: { debugRaw: true, onRawDebug: (entry) => rawPayloads.push(entry) },
      },
    );
    assert.equal(Object.hasOwn(envelope.data.results[0].data, 'raw'), false);
    assert.equal(rawPayloads.length, 1);
    assert.equal(rawPayloads[0].entries[0].path, 'results[0].data.raw');
  });
});
