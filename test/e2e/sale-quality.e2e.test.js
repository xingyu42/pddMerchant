import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { runCli } from '../helpers/isolated-cli.js';
import { createSaleQualityFixtures } from '../fixtures/test-data.js';

describe('diagnose after-sales e2e', () => {
  it('returns factual macro after-sales summary, trend and top refund goods without thumb urls or advice', () => {
    const { status, stdout, envelope } = runCli(['diagnose', 'after-sales', '--days', '7'], {
      fixtures: createSaleQualityFixtures(),
    });
    assert.equal(status, 0);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.command, 'diagnose.after-sales');
    assert.equal(envelope.data.ready_date, '2026-10-30');
    assert.equal(envelope.data.snapshot.refund_rate_30d_pct, 18.5);
    assert.equal(envelope.data.top_goods.length, 1);
    for (const forbidden of ['hdThumbUrl', 'sale-quality-thumb', 'checkInsurancePunish', '建议', '评分']) {
      assert.equal(stdout.includes(forbidden), false, `stdout must not include ${forbidden}`);
    }
  });

  it.each(['0', '31', 'abc'])('rejects invalid --days %s with E_USAGE without browser launch', (days) => {
    const { status, envelope } = runCli(['diagnose', 'after-sales', '--days', days], {
      fixtures: createSaleQualityFixtures(),
    });
    assert.equal(status, 2);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'E_USAGE');
    assert.equal(envelope.command, 'diagnose.after-sales');
  });
});
