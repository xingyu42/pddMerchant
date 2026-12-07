import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
import { normalizeSourceBrowserMode, SOURCE_BROWSER_MODES } from '../../src/infra/source-browser-mode.js';

describe('infra/source-browser-mode', () => {
  it('defines allowed source browser modes and normalizes inherit/headed values', () => {
    assert.deepEqual([...SOURCE_BROWSER_MODES], ['inherit', 'headed']);
    assert.equal(normalizeSourceBrowserMode(undefined), 'inherit');
    assert.equal(normalizeSourceBrowserMode('inherit'), 'inherit');
    assert.equal(normalizeSourceBrowserMode('headed'), 'headed');
    assert.equal(normalizeSourceBrowserMode('', { allowEmpty: true }), 'inherit');
  });

  it('rejects unsupported values with E_CONFIG_INVALID', () => {
    for (const invalid of ['', 'headless', 'isolated-headed', 'HEADED', ' ', null, 1]) {
      assert.throws(
        () => normalizeSourceBrowserMode(invalid, { label: 'PDD_SOURCE_BROWSER_MODE' }),
        (err) => err instanceof PddCliError
          && err.code === 'E_CONFIG_INVALID'
          && err.exitCode === ExitCodes.GENERAL
          && err.message.includes('PDD_SOURCE_BROWSER_MODE')
          && err.detail?.source === 'runtime'
          && err.detail?.reason === 'invalid_source_browser_mode',
      );
    }
  });
});
