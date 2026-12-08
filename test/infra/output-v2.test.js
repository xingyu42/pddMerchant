import { describe, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { batchRenderer, buildBatchEnvelope, buildEnvelope, emit, ENVELOPE_VERSION } from '../../src/infra/output.js';
import { errorToEnvelope, ExitCodes, PddCliError } from '../../src/infra/errors.js';

function captureHumanOutput(envelope) {
  const writes = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { writes.push(String(chunk)); return true; });
  emit(envelope, { noColor: true, tty: false });
  vi.restoreAllMocks();
  return writes.join('').split('\n');
}

describe('envelope version', () => {
  it('is 2 for single, batch and error envelopes', () => {
    assert.equal(ENVELOPE_VERSION, 2);
    assert.equal(buildEnvelope({ ok: true, command: 'x', data: {} }).meta.v, 2);
    assert.equal(buildBatchEnvelope('x', { a: { ok: true, data: {} } }).meta.v, 2);
    assert.equal(errorToEnvelope('x', new PddCliError({ code: 'E_USAGE', message: 'bad' })).meta.v, 2);
  });

  it('cannot be overridden by caller meta', () => {
    assert.equal(buildEnvelope({ ok: true, command: 'x', data: {}, meta: { v: 1 } }).meta.v, 2);
  });
});

describe('human rendering', () => {
  it('prints headline lines first, then items as rows and remaining keys as key/value', () => {
    const lines = captureHumanOutput({
      ok: true,
      command: 'orders.list',
      data: {
        headline: ['近 7 天共 2 单', '待发货 1 单'],
        items: [{ order_sn: 'A1', status: '待发货' }, { order_sn: 'B2', paid_amount_yuan: 1.5 }],
        total: 2,
      },
    });
    assert.equal(lines[0], 'OK  orders.list');
    assert.deepEqual(lines.slice(1, 3), ['近 7 天共 2 单', '待发货 1 单']);
    const body = lines.join('\n');
    assert.match(body, /paid_amount_yuan/);
    assert.match(body, /total/);
    assert.doesNotMatch(body, /headline|"order_sn"/);
  });

  it('keeps the key/value table for objects without headline or items', () => {
    const body = captureHumanOutput({ ok: true, command: 'x', data: { a: 1 } }).join('\n');
    assert.match(body, /key/);
    assert.match(body, /value/);
  });
});

describe('batch envelope partial-failure alignment', () => {
  it('keeps pure success and pure failure entries unchanged while retaining both data and error for partial accounts', () => {
    const rawCaptures = [];
    const envelope = buildBatchEnvelope(
      'run',
      {
        'shop-ok': {
          ok: true,
          data: { headline: ['成功'], items: [] },
          error: null,
          latency_ms: 15,
        },
        'shop-fail': {
          ok: false,
          data: null,
          error: { code: 'E_AUTH_EXPIRED', message: 'expired' },
          exit_code: ExitCodes.AUTH,
          latency_ms: 20,
        },
        'shop-partial': {
          ok: false,
          exit_code: ExitCodes.PARTIAL,
          data: { headline: ['部分失败'], results: [{ id: 'orders.list', ok: true }], raw: { data_secret: 1 } },
          error: { code: 'E_PARTIAL', message: '1/2 failed', raw: { err_secret: 2 } },
          latency_ms: 35,
        },
      },
      { exit_code: ExitCodes.PARTIAL, latency_ms: 80, correlation_id: 'batch-1' },
      { debugRaw: true, onRawDebug: (payload) => rawCaptures.push(payload) },
    );

    assert.deepEqual(Object.keys(envelope.data.accounts['shop-ok']), ['ok', 'data', 'latency_ms']);
    assert.deepEqual(Object.keys(envelope.data.accounts['shop-fail']), ['ok', 'error', 'latency_ms']);
    assert.deepEqual(Object.keys(envelope.data.accounts['shop-partial']), ['ok', 'data', 'error', 'latency_ms']);
    assert.deepEqual(envelope.data.accounts['shop-partial'].data, {
      headline: ['部分失败'],
      results: [{ id: 'orders.list', ok: true }],
    });
    assert.deepEqual(envelope.data.accounts['shop-partial'].error, {
      code: 'E_PARTIAL',
      message: '1/2 failed',
    });
    assert.equal(envelope.error.code, 'E_PARTIAL');
    assert.equal(rawCaptures.length, 1);
    assert.deepEqual(
      rawCaptures[0].entries.map((entry) => entry.path),
      ['accounts.shop-partial.raw', 'accounts.shop-partial.error.raw'],
    );
  });

  it('emits E_PARTIAL instead of E_BATCH_ALL_FAILED when accounts have partial query failures and renders partial data', () => {
    const partialOnly = buildBatchEnvelope(
      'run',
      {
        'shop-a': {
          ok: false,
          exit_code: ExitCodes.PARTIAL,
          data: { headline: ['批量执行完成：共 2 项，成功 1 项，失败 1 项'] },
          error: { code: 'E_PARTIAL', message: '共 2 项查询，成功 1 项，失败 1 项' },
          latency_ms: 50,
        },
      },
      { exit_code: ExitCodes.PARTIAL },
    );
    assert.equal(partialOnly.ok, false);
    assert.equal(partialOnly.error.code, 'E_PARTIAL');

    const allFailed = buildBatchEnvelope(
      'run',
      {
        'shop-a': {
          ok: false,
          exit_code: ExitCodes.AUTH,
          data: null,
          error: { code: 'E_AUTH_EXPIRED', message: 'expired' },
          latency_ms: 10,
        },
      },
      { exit_code: ExitCodes.AUTH },
    );
    assert.equal(allFailed.error.code, 'E_BATCH_ALL_FAILED');

    const rendered = batchRenderer({
      'shop-a': {
        ok: false,
        command: 'run',
        data: { headline: ['批量执行完成：共 2 项，成功 1 项，失败 1 项'] },
        error: { code: 'E_PARTIAL', message: '1/2 failed' },
        latency_ms: 50,
      },
    }, { useColor: false });
    assert.match(rendered, /批量执行完成：共 2 项，成功 1 项，失败 1 项/);
    assert.match(rendered, /\[E_PARTIAL\] 1\/2 failed/);
  });
});
