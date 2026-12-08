export async function loadRuntimeBundle({
  parsedEnv,
  seal,
  clock,
  env,
  overrides,
  includeConsole = false,
}) {
  if (parsedEnv.mode === 'fixture') {
    const { createFixtureBundle } = await import('./bundles/fixture-bundle.js');
    return createFixtureBundle({ seal, clock, parsedEnv, env, overrides, includeConsole });
  }
  const { createLiveBundle } = await import('./bundles/live-bundle.js');
  return createLiveBundle({ seal, clock, env, overrides, includeConsole });
}
