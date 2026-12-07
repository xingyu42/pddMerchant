import { ExitCodes, PddCliError } from './errors.js';

export const SOURCE_BROWSER_MODES = Object.freeze(new Set(['inherit', 'headed']));

/**
 * Validate and normalize the consumer source browser isolation mode (`inherit` | `headed`).
 */
export function normalizeSourceBrowserMode(mode, { allowEmpty = false, label = 'sourceBrowserMode' } = {}) {
  if (mode === undefined || (allowEmpty && mode === '')) return 'inherit';
  if (typeof mode !== 'string' || !SOURCE_BROWSER_MODES.has(mode)) {
    throw new PddCliError({
      code: 'E_CONFIG_INVALID',
      message: `Unsupported ${label}: ${String(mode)}`,
      detail: {
        source: 'runtime',
        reason: 'invalid_source_browser_mode',
        value: mode ?? null,
      },
      exitCode: ExitCodes.GENERAL,
    });
  }
  return mode;
}
