import { join } from 'node:path';
import { PddCliError, ExitCodes } from '../../infra/errors.js';
import { resolveEndpointStrategy } from '../endpoint-strategy-resolver.js';
import { FixtureStore } from './core.js';

export function throwFixtureError(fixture, name, defaultMessage = `mock fixture ${name} business error`) {
  if (!fixture?.__throws) return;
  const error = fixture.__error ?? {};
  throw new PddCliError({
    code: error.code ?? 'E_BUSINESS',
    message: error.message ?? defaultMessage,
    hint: error.hint ?? '',
    detail: error.detail ?? null,
    exitCode: error.exitCode ?? ExitCodes.BUSINESS,
  });
}

function emptyPage(meta, fixture) {
  throwFixtureError(fixture, meta.name);
  const path = meta.fixtureListKey?.split('.');
  const raw = structuredClone(fixture);
  const parent = path?.slice(0, -1).reduce((value, key) => value?.[key], raw);
  const key = path?.at(-1);
  if (!parent || !Array.isArray(parent[key])) {
    throw new PddCliError({
      code: 'E_FIXTURE_SHAPE',
      message: `mockRunEndpoint(${meta.name}): fixtureListKey must locate an upstream array`,
      exitCode: ExitCodes.GENERAL,
    });
  }
  parent[key] = [];
  return raw;
}

export function tryLoadFixture(fixtureStore, relPath) {
  if (!fixtureStore || typeof fixtureStore.load !== 'function') return null;
  try {
    return fixtureStore.load(relPath);
  } catch (error) {
    if (error?.code !== 'E_FIXTURE_MISSING') throw error;
    return null;
  }
}

export function hasSequenceFixture(fixtureStore, spec) {
  return Array.isArray(tryLoadFixture(fixtureStore, join('endpoints', `${spec.name}.json`))?.__sequence);
}

function loadVariantFixture(store, meta, params) {
  const variant = meta.fixtureVariantKey ? params[meta.fixtureVariantKey] : null;
  return variant == null ? null : tryLoadFixture(store, join('endpoints', `${meta.name}.${variant}.json`));
}

function loadEndpointFixture(store, meta, page) {
  const paged = tryLoadFixture(store, join('endpoints', `${meta.name}.page${page}.json`));
  if (paged) return paged;
  const base = store.load(join('endpoints', `${meta.name}.json`));
  return page === 1 ? base : emptyPage(meta, base);
}

function readRawEndpointFixture(meta, params = {}, fixtureStore = new FixtureStore()) {
  if (!meta?.name) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: 'mockRunEndpoint: meta.name is required',
      exitCode: ExitCodes.USAGE,
    });
  }
  const raw = loadVariantFixture(fixtureStore, meta, params)
    ?? loadEndpointFixture(fixtureStore, meta, params.page ?? 1);
  throwFixtureError(raw, meta.name);
  return raw;
}

export function mockRunEndpoint(meta, params = {}, fixtureStore = new FixtureStore()) {
  return structuredClone(readRawEndpointFixture(meta, params, fixtureStore));
}

export function createFixtureEndpointTransport({
  fixtureStore = new FixtureStore(),
  readEndpoint = mockRunEndpoint,
} = {}) {
  const positions = new Map();
  return {
    skipRateLimit: true,
    requiresPage: false,
    async send(spec, params = {}) {
      const { strategy } = resolveEndpointStrategy(spec);
      if (strategy !== 'page-api' && strategy !== 'yingxiao-api') {
        throw new PddCliError({
          code: 'E_USAGE',
          message: `${spec?.name ?? 'endpoint'}: unsupported endpoint strategy: ${String(strategy)}`,
          detail: { endpoint: spec?.name, strategy: strategy ?? null },
          exitCode: ExitCodes.USAGE,
        });
      }
      let raw = readEndpoint === mockRunEndpoint
        ? readRawEndpointFixture(spec, params, fixtureStore)
        : await readEndpoint(spec, params, fixtureStore);
      if (Array.isArray(raw?.__sequence)) {
        const index = positions.get(spec.name) ?? 0;
        if (index >= raw.__sequence.length) {
          throw new PddCliError({
            code: 'E_FIXTURE_SHAPE', message: `fixture sequence exhausted: ${spec.name}`, exitCode: ExitCodes.GENERAL,
          });
        }
        positions.set(spec.name, index + 1);
        raw = raw.__sequence[index];
        throwFixtureError(raw, spec.name);
      }
      return { status: 200, raw: structuredClone(raw), response: { status: () => 200 } };
    },
  };
}
