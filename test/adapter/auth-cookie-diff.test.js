import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { hasAuthScopedCookieChange } from '../../src/adapter/auth-cookie-diff.js';

const NOW = Date.parse('2026-12-08T12:00:00.000Z');
const NOW_SEC = Math.floor(NOW / 1000);
const BASE_EXPIRES = NOW_SEC + 86_400;

function boundBaseline(cookies, origins = []) {
  return {
    cookies,
    origins,
    merchant_auth: { version: 1, mall_id: '900001' },
  };
}

function passCookie(overrides = {}) {
  return {
    name: 'PASS_ID',
    value: 'synthetic-pass',
    domain: '.pinduoduo.com',
    path: '/',
    expires: BASE_EXPIRES,
    secure: true,
    httpOnly: true,
    sameSite: 'Lax',
    ...overrides,
  };
}

describe('hasAuthScopedCookieChange', () => {
  it('marks unbound or missing baseline states dirty so legacy accounts complete first bind', () => {
    const cookies = [passCookie()];
    assert.equal(hasAuthScopedCookieChange({ cookies, origins: [] }, { cookies, origins: [] }, { now: NOW }), true);
    assert.equal(
      hasAuthScopedCookieChange({ cookies, origins: [], merchant_auth: { version: 1, mall_id: null } }, { cookies, origins: [] }, { now: NOW }),
      true,
    );
    assert.equal(hasAuthScopedCookieChange(null, { cookies, origins: [] }, { now: NOW }), true);
    assert.throws(
      () => hasAuthScopedCookieChange({ cookies, origins: [], merchant_auth: { version: 2, mall_id: '900001' } }, { cookies, origins: [] }, { now: NOW }),
      { code: 'E_AUTH_STATE_CORRUPT' },
    );
  });

  it('returns false when auth-scoped cookies are materially unchanged despite telemetry, localStorage, ordering, or <1h expiry drift', () => {
    const baseline = boundBaseline([
      passCookie(),
      passCookie({ name: 'SESSION_AUX', value: 's1', domain: '.MMS.PINDUODUO.COM', path: undefined, expires: undefined }),
      passCookie({ name: 'OLD_EXPIRED', value: 'gone', expires: NOW_SEC - 10 }),
      passCookie({ name: 'EPOCH_EXPIRED', value: 'zero', expires: 0 }),
      passCookie({ name: 'AT_NOW_EXPIRED', value: 'edge', expires: NOW_SEC }),
    ], [{ origin: 'https://mms.pinduoduo.com', localStorage: [{ name: 'k', value: 'v1' }] }]);

    const current = {
      cookies: [
        passCookie({ name: 'SESSION_AUX', value: 's1', domain: '.mms.pinduoduo.com', path: '/', expires: -1, sameSite: 'None' }),
        passCookie({ expires: BASE_EXPIRES + 3599, httpOnly: false }),
        { name: '_nano_fp', value: 'telemetry', domain: '.pinduoduo.com', path: '/goods/goods_list', expires: BASE_EXPIRES },
        { name: 'promo_track', value: '1', domain: '.yingxiao.pinduoduo.com', path: '/', expires: BASE_EXPIRES },
        { name: 'third_party', value: '1', domain: 'analytics.example.test', path: '/', expires: BASE_EXPIRES },
      ],
      origins: [{ origin: 'https://mms.pinduoduo.com', localStorage: [{ name: 'k', value: 'v2' }, { name: 'ts', value: '123' }] }],
    };

    assert.equal(hasAuthScopedCookieChange(baseline, current, { now: NOW }), false);

    const slightlyShorter = {
      cookies: [
        passCookie({ expires: BASE_EXPIRES - 3599 }),
        passCookie({ name: 'SESSION_AUX', value: 's1', domain: '.mms.pinduoduo.com', path: '/', expires: -1 }),
      ],
      origins: [],
    };
    assert.equal(hasAuthScopedCookieChange(baseline, slightlyShorter, { now: NOW }), false);
  });

  it('detects added or removed cookies scoped to any of the three fixed merchant auth URLs', () => {
    const baseline = boundBaseline([
      passCookie(),
      passCookie({ name: 'ID_SCOPE', value: 'id-1', domain: 'mms.pinduoduo.com', path: '/earth/api/mallInfo/querySimpleCredential' }),
      passCookie({ name: 'AUDIT_SCOPE', value: 'au-1', domain: 'mms.pinduoduo.com', path: '/earth/api/mallInfo/queryMallAuditInfo' }),
    ]);

    const addedJanus = {
      cookies: [...baseline.cookies, passCookie({ name: 'NEW_JANUS', value: 'j1', domain: 'mms.pinduoduo.com', path: '/janus' })],
      origins: [],
    };
    assert.equal(hasAuthScopedCookieChange(baseline, addedJanus, { now: NOW }), true);

    const removedIdentity = { cookies: [baseline.cookies[0], baseline.cookies[2]], origins: [] };
    assert.equal(hasAuthScopedCookieChange(baseline, removedIdentity, { now: NOW }), true);

    const removedAudit = { cookies: [baseline.cookies[0], baseline.cookies[1]], origins: [] };
    assert.equal(hasAuthScopedCookieChange(baseline, removedAudit, { now: NOW }), true);
  });

  it('detects value, partitionKey, leading-dot domain, and same-name multi-path changes', () => {
    const baseline = boundBaseline([passCookie()]);

    assert.equal(hasAuthScopedCookieChange(baseline, { cookies: [passCookie({ value: 'rotated-pass' })], origins: [] }, { now: NOW }), true);
    assert.equal(
      hasAuthScopedCookieChange(baseline, { cookies: [passCookie({ partitionKey: 'https://mms.pinduoduo.com' })], origins: [] }, { now: NOW }),
      true,
    );
    assert.equal(
      hasAuthScopedCookieChange(baseline, { cookies: [passCookie({ domain: 'pinduoduo.com' })], origins: [] }, { now: NOW }),
      true,
    );
    assert.equal(
      hasAuthScopedCookieChange(
        baseline,
        { cookies: [passCookie(), passCookie({ path: '/janus', value: 'synthetic-pass' })], origins: [] },
        { now: NOW },
      ),
      true,
    );
  });

  it('detects session/persistent toggles, >=3600s expiry shifts, and duplicate keys', () => {
    const persistentBase = boundBaseline([passCookie({ expires: BASE_EXPIRES })]);
    const sessionBase = boundBaseline([passCookie({ expires: -1 })]);

    assert.equal(hasAuthScopedCookieChange(persistentBase, { cookies: [passCookie({ expires: -1 })], origins: [] }, { now: NOW }), true);
    assert.equal(hasAuthScopedCookieChange(sessionBase, { cookies: [passCookie({ expires: BASE_EXPIRES })], origins: [] }, { now: NOW }), true);
    assert.equal(hasAuthScopedCookieChange(persistentBase, { cookies: [passCookie({ expires: BASE_EXPIRES + 3600 })], origins: [] }, { now: NOW }), true);
    assert.equal(hasAuthScopedCookieChange(persistentBase, { cookies: [passCookie({ expires: BASE_EXPIRES - 3600 })], origins: [] }, { now: NOW }), true);

    assert.equal(
      hasAuthScopedCookieChange(
        persistentBase,
        { cookies: [passCookie({ expires: BASE_EXPIRES }), passCookie({ expires: BASE_EXPIRES })], origins: [] },
        { now: NOW },
      ),
      true,
    );
  });
});
