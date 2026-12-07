import { get, run, transaction } from '../infra/db.js';
import { ExitCodes, PddCliError } from '../infra/errors.js';
import {
  SOURCE_CACHE_VERSION,
  cacheError,
  normalizeCacheGoodsId,
  parseSourceCachePayload,
  serializeSourceCachePayload,
} from './goods-publish/source-normalizer.js';

export const DEFAULT_SOURCE_CACHE_TTL_MS = 3 * 24 * 60 * 60 * 1000;

function invalidTtlError() {
  return new PddCliError({
    code: 'E_CONFIG_INVALID',
    message: 'sourceCacheTtlMs 必须为正整数毫秒',
    detail: { field: 'sourceCacheTtlMs' },
    exitCode: ExitCodes.GENERAL,
  });
}

export function createSourceGoodsCache({ ttlMs = DEFAULT_SOURCE_CACHE_TTL_MS, now = Date.now } = {}) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw invalidTtlError();
  }

  return {
    async read(goodsId) {
      const normalizedId = normalizeCacheGoodsId(goodsId);
      const row = get(
        'SELECT version, payload_json, cached_at, expires_at FROM goods_publish_source_cache WHERE goods_id = ?',
        normalizedId,
      );
      if (!row) return null;

      const nowMs = now();
      const expiresAtMs = Date.parse(row.expires_at);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
        run('DELETE FROM goods_publish_source_cache WHERE goods_id = ?', normalizedId);
        return null;
      }
      if (row.version !== SOURCE_CACHE_VERSION) {
        throw cacheError('E_SOURCE_CACHE_INVALID', 'unsupported row version');
      }
      return parseSourceCachePayload(normalizedId, row.payload_json);
    },

    async write(goodsId, source) {
      const normalizedId = normalizeCacheGoodsId(goodsId);
      const nowMs = now();
      const cachedAt = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + ttlMs).toISOString();
      const serialized = serializeSourceCachePayload(normalizedId, source, { cachedAt, pretty: false });

      transaction(() => {
        run('DELETE FROM goods_publish_source_cache WHERE expires_at <= ?', cachedAt);
        run(
          `INSERT INTO goods_publish_source_cache (goods_id, version, payload_json, cached_at, expires_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(goods_id) DO UPDATE SET
             version = excluded.version,
             payload_json = excluded.payload_json,
             cached_at = excluded.cached_at,
             expires_at = excluded.expires_at`,
          normalizedId,
          SOURCE_CACHE_VERSION,
          serialized,
          cachedAt,
          expiresAt,
        );
      });
      return true;
    },

    async remove(goodsId) {
      const normalizedId = normalizeCacheGoodsId(goodsId);
      const result = run('DELETE FROM goods_publish_source_cache WHERE goods_id = ?', normalizedId);
      return Number(result.changes) > 0;
    },
  };
}

export const defaultSourceGoodsCache = createSourceGoodsCache();
