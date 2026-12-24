# Goods Publish Contract

## 1. Scope / Trigger

适用于修改商品发布与选品链路：`src/services/goods-publish.js`、`src/services/goods-publish/**`、`src/services/goods-publish-source-cache.js`、`src/services/views/goods-publish.js`、`src/adapter/goods-publish/**`、`src/adapter/endpoints/goods-publish.js`、`docs/goods-publish-api-recon.md` 相关实现。

## 2. Signatures

典型流程：

```text
goods publish command
  -> resolve cost template and source cache
  -> scrape/normalize source only on cache miss
  -> run pre-draft plan (evidence, SKU previews, pricing, full-count discount)
  -> open merchant draft via page-api (category/detail + isOpenToMall -> create_new -> template/mall)
  -> run post-draft property plan & dynamic convergence (template/with/property), resolve spec IDs (query/spec/*), upload media via pure-JS API (api-media-uploader)
  -> assemble & strictly guard edit payload (api-payload-builder + property-handlers + draft-guard)
  -> save draft (action/edit), verify planned properties (template/mall), save & verify detail decoration (decoration/commit/save + query/V2), verify draft detail (query/commit/detail)
  -> draftOnly returns OR --confirm calls submit endpoint
  -> stable publish result
```

重要 env：

```text
PDD_SCRAPE_SIMULATE=0                  disable human-behavior simulation
PDD_SCRAPE_SOFTBLOCK_THRESHOLD=<n>     consecutive soft-block hits before cooldown; default 2
PDD_SCRAPE_SOFTBLOCK_COOLDOWN_MS=<ms>  cooldown duration; default 7200000
PDD_SOURCE_CACHE_TTL_MS=<ms>           SQLite source cache TTL in ms; default 259200000 (3d)
```

冷却状态：`data/scrape-cooldown.json`。

## 3. Contracts

- `draftOnly: true` MUST still create and verify the merchant draft; it skips only the final submit endpoint。
- Without explicit cost-template selection, the service MAY use `templates[0]` only after verifying the normalized template list is present and non-empty。
- Normalizers MUST strip raw platform-only keys and return stable schema for envelope `data`。
- When no valid temporary source cache exists, source-scrape IP soft-block cooldown MUST short-circuit both in `prepare()` (before cost-template resolution) and again in `fetch()` immediately before live page scraping on cache miss (preventing cross-process cooldown races and preventing `recordSuccess()` from clearing a concurrent cooldown; cache hits continue skipping cooldown)。
- `--confirm` submission MUST verify `submit?.success === true` inside `submit_draft` before returning `status: submitted`; non-confirmed results throw `E_GENERAL` (`detail.stage = 'submit_draft'`). Cached source data stays in SQLite until TTL expiration.
- Logs/output MUST redact sensitive media/contact fields such as `goods_image`、`phone`、`addr`、receiver fields。
- Source empty-shell (`_fiberFound === false && _appWall === true`) MUST be classified before missing price/SKU. It is an IP/page degradation signal, not consumer-account degradation, and MUST NOT delete consumer auth.
- Multi-SKU draft building MUST fail before any merchant draft write unless source data provides per-SKU price/stock plus a verified dimension-to-spec mapping. Never silently fall back to single-SKU fields.
- Detail-image upload MUST upload each image via pure-JS API (`api-media-uploader.js`), preserve deterministic order, enforce `max 100` (merging `result.warnings` and emitting `detail_image_truncated` when capped; note that categories with `detail_gallery_limit: false` show a 50-image editor cap and `>50` server behavior remains unverified), warn on partial completion, stop the save flow when every image fails, and verify saved floors via `decoration/commit/query/V2`.
- Platform business/rate-limit errors MUST map to existing `PddCliError` / `ExitCodes` rather than new ad-hoc codes。

## 4. Validation & Error Matrix

| 条件                                    | 行为                                                                  |
| --------------------------------------- | --------------------------------------------------------------------- |
| no cost templates available             | business error with hint, no draft/save/submit                        |
| `draftOnly: true`                       | create and verify draft, return `status: draft`, no submit endpoint   |
| source scrape hits soft-block threshold | enter cooldown and return mapped soft-block/rate-limit/business error |
| cooldown active                         | short-circuit before request, include retry/cooldown hint             |
| platform code is rate limiting          | map to `ExitCodes.RATE_LIMIT` where applicable                        |
| malformed source/product input          | usage/business error before endpoint writes                           |
| source empty shell                      | `E_RATE_LIMIT`, record soft-block cooldown, keep consumer auth         |
| multi-SKU without verified spec mapping | `E_BUSINESS` before any draft write                                   |
| detail image partial/all failure        | warning on partial; `E_BUSINESS` when none complete                   |

## 5. Good/Base/Bad Cases

- Good：assemble and verify a draft from normalized source data, return draft status by default, and submit only when the caller explicitly requested `--confirm`。
- Base：cost-template fallback uses the first normalized template after validating the list。
- Bad：always calling submit and then labeling response as dry-run; this violates write safety。

## 6. Tests Required

- Unit tests for payload normalizers, template fallback, cooldown state handling。
- Fixture tests proving draft-only saves/verifies a draft but does not call submit。
- Regression tests for soft-block threshold/cooldown env defaults and overrides。
- Redaction tests ensuring media/contact fields do not appear raw in logs/debug output。
- Regression tests asserting empty shell cannot become `E_RISK_CONTROL_SOFT`, multi-SKU stops before draft write, and detail uploads preserve deterministic per-image results and fail closed when all fail.

## 7. Wrong vs Correct

### Wrong

```js
if (options.draftOnly) return { source, status: 'draft' }; // no merchant draft was saved
return submitGoods(ctx, source);
```

### Correct

```js
const draft = await createAndFillDraft(normalizeSource(rawSource));
await saveAndVerifyDraft(draft);
if (options.draftOnly) return { goods_id: draft.goodsId, status: 'draft' };
await submitGoods(ctx, draft);
return { goods_id: draft.goodsId, status: 'submitted' };
```

## 8. Scenario: Qingguo Short-Lived Proxy For Source Fetch

### 8.1 Scope / Trigger

Use this contract when changing consumer-side source scraping in `goods publish --url`, `src/adapter/goods-publish/qingguo-proxy.js`, consumer context proxy options, or source-scrape retry/cooldown behavior. The proxy boundary MUST NOT spread to merchant draft, form-fill, save, submit, or unrelated commands.

### 8.2 Signatures

```text
PDD_SOURCE_PROXY_PROVIDER=qingguo
PDD_QINGGUO_AUTH_KEY=<extraction-auth-key>
PDD_QINGGUO_AREA=<optional-six-digit-area-codes>
```

```js
const lease = await acquireQingguoProxyLease(config, { signal: ctx.signal });
await createConsumerContext(browser, {
  storageState: loadAuthState(consumerAccountId).state,
  proxy: { server: lease.server },
});
```

Consumer login and source fetching inherit the host-platform `RuntimeBrowserProfile` from the caller's Browser session (see `ADR-0002`). The flow MUST NOT save a desktop login snapshot and then reuse it under an iPhone UA, mobile viewport, or custom caller-defined fingerprint overrides.

### 8.3 Contracts

- Default is direct source scraping; only provider value `qingguo` enables proxy mode.
- A valid temporary source cache is resolved before proxy configuration. Cache hits MUST bypass provider validation, lease acquisition, consumer Context creation, and source-page requests because no live source fetch is needed.
- `PDD_QINGGUO_AREA` optionally filters extraction by one or more comma-separated six-digit area codes. When unset, extraction remains random-area.
- Proxy mode is fail-closed. Configuration, acquisition, or connection failure MUST NOT retry through direct networking.
- Each attempt acquires one lease and creates one fresh consumer context. Leases and contexts MUST NOT be reused across attempts or products.
- The shared consumer auth snapshot is read-only; proxy attempts MUST NOT persist storage state.
- Maximum attempts are 3, but only proxy infrastructure failures consume retry attempts. Infrastructure failures back off 500ms then 1000ms using the command abort signal.
- `captcha`, `slider`, `risk-modal`, `E_AUTH_EXPIRED`, proxy auth/quota/rate-limit, abort, and unknown program errors stop immediately.
- Missing price or SKU confirms consumer-account degradation on the first occurrence. The fetch MUST stop, permanently remove the current consumer auth snapshot, and MUST NOT update the global scrape cooldown. Recovery requires another consumer account login.
- A successful consumer login clears any previous source-scrape cooldown so the replacement account may make one immediate fetch attempt.
- Empty-shell failures stop immediately and do not rotate to another proxy. Successful scraping keeps the existing `recordSuccess()` behavior.
- Chromium may surface an upstream Qingguo HTTP 407 as `ERR_TUNNEL_CONNECTION_FAILED`; for this provider it maps to `E_PROXY_AUTH` and stops after one lease.
- Retry recovery adds `source_proxy_retry_recovered` through the command reserved `warnings` channel so it reaches `meta.warnings`.
- Proxy node, port, extraction AuthKey, and raw provider response MUST NOT enter envelope data/errors or logs. Proxy node username/password authentication is not configured in the first version. Verbose logs may contain provider, attempt, area, ISP, remaining milliseconds, result code, and hashed request ID.

### 8.4 Validation & Error Matrix

| Condition | Result |
| --- | --- |
| provider missing | direct path unchanged |
| provider unsupported or credentials incomplete on cache miss | `E_USAGE`, before cost-template, proxy, or PDD live requests |
| invalid key, permissions, HTTP 401/403/407 | `E_PROXY_AUTH`, exit 3, no retry |
| balance or extraction quota exhausted | `E_PROXY_QUOTA`, exit 6, no retry |
| provider rate limit | `E_PROXY_RATE_LIMIT`, exit 4, no retry |
| no resource, provider 5xx, acquisition timeout | `E_PROXY_UNAVAILABLE`, exit 5, retry within budget |
| proxy tunnel/connection timeout or refusal | `E_PROXY_NETWORK`, exit 5, retry within budget |
| `ERR_TUNNEL_CONNECTION_FAILED` from Qingguo | `E_PROXY_AUTH`, exit 3, no retry |
| missing price/SKU or `E_RISK_CONTROL_SOFT` | remove consumer auth snapshot and stop immediately; no global cooldown update |
| empty-shell | stop immediately; no proxy rotation |
| retry succeeds on attempt 2 or 3 | success envelope plus `meta.warnings += source_proxy_retry_recovered` |

### 8.5 Good / Base / Bad Cases

- Good: proxy mode acquires a fresh lease for each consumer context, succeeds on attempt 2, closes both contexts, and emits only a recovery warning.
- Base: provider is unset and the original single direct consumer context path runs unchanged.
- Bad: proxy acquisition fails and code silently calls the direct scraper; this violates fail-closed behavior and can burn the blocked local exit.

### 8.6 Tests Required

- Adapter unit: disabled/complete/incomplete config, optional area normalization/validation, provider error mapping, fixed `num=1&distinct=true`, deadline protection, abort propagation, and no raw request ID.
- Browser unit: optional proxy reaches only `browser.newContext()` and partial initialization closes the context.
- Service unit: fresh contexts across infrastructure retries, recovery warning, first degradation stops, auth snapshot removal, and cleanup failure is fail-closed.
- Service unit: empty shell keeps consumer auth, and tunnel-auth classification acquires only one lease.
- Command fixture e2e: publish warnings live in `meta.warnings`, JSON stdout remains one envelope, and `data` does not own the warnings channel.
- Full `npm test` is required because this changes adapter, service, command, envelope warnings, and shared browser context code.

### 8.7 Wrong vs Correct

#### Wrong

```js
try {
  return await scrapeWithProxy();
} catch {
  return scrapeDirect(); // leaks out of the fail-closed boundary
}
```

#### Correct

```js
const source = proxyConfig.enabled
  ? await scrapeWithFreshProxyContexts(ctx, goodsId, proxyConfig)
  : await scrapeDirect(ctx, goodsId);
```

## 9. Scenario: Temporary Source Cache For Publish Reuse

### 9.1 Scope / Trigger

Use this contract when changing `publishGoodsFromLink()`, source-scrape ordering, goods-publish retry behavior, or `goods_publish_source_cache` SQLite storage in `src/services/goods-publish-source-cache.js`. The cache is a TTL-bounded short-lived retry/fetch aid (`DEFAULT_SOURCE_CACHE_TTL_MS = 259200000` / 3 days), not a durable product catalog.

### 9.2 Signatures

```js
const cache = createSourceGoodsCache({
  ttlMs: runtimeConfig?.sourceCacheTtlMs, // positive int ms, default 259_200_000 (3d)
  now: clock.now,
});

await cache.read(goodsId);          // valid non-expired source object or null (expired rows deleted)
await cache.write(goodsId, source); // transactional expired-row prune + upsert with cached_at & expires_at
await cache.remove(goodsId);        // explicit invalidation hook; true when removed, false when absent
```

```text
SQLite table goods_publish_source_cache in data/pdd.db (PDD_DB_PATH)
Columns: goods_id PRIMARY KEY, version, payload_json, cached_at, expires_at (+ expires_at index)
```

### 9.3 Contracts

- Cache keys MUST be normalized numeric `goods_id` values; URL form and plain-ID form share one SQLite row.
- Cache reads MUST happen before source cooldown and Qingguo configuration checks. A hit (non-expired row where `expires_at > now()`) skips consumer Context creation, proxy acquisition, and source-page requests, but merchant auth, mall context, cost template, category, draft, and optional submit still run.
- Expired rows (`expires_at <= now()` or unparseable `expires_at`) MUST NOT hit: `read()` deletes the expired row for `goods_id` and returns `null`; `write()` opportunistically prunes all rows with `expires_at <= cached_at` in the same SQLite transaction before upserting the fresh row.
- `ttlMs` MUST be a positive safe integer in milliseconds (configured via `config/config.example.json` `sourceCacheTtlMs` or `PDD_SOURCE_CACHE_TTL_MS`); invalid values fail with `E_CONFIG_INVALID`.
- Only a successful, validated live scrape may be cached. The SQLite `version` column (`SOURCE_CACHE_VERSION = 4`) serves as the internal cache-invalidation revision; `payload_json` stores the flat normalized source object directly (no outer `{ version, goods_id, cached_at, source }` JSON wrapper), including `goodsID`, title, category IDs, carousel/detail image URLs, positive integer `sourceReferencePriceCents`, bounded `goodsProperties`, `skuDimensions`, and normalized `skus[]` (`sourceSkuId`, `specValues`, positive group/single price cents, non-negative stock, `thumbUrl`). Rows with mismatched SQL `version` or legacy/incomplete JSON payloads are misses. Diagnostic `_` fields, cookies, AuthKey, proxy data, and request IDs MUST NOT be written.
- Writes MUST execute inside a synchronous SQLite `transaction` (`ON CONFLICT(goods_id) DO UPDATE`). Read/write failures in `SourceProductFetcher` remain optimization failures and MUST fall back or continue without changing the publish result.
- Both failed publish attempts and successful publishes (verified draft save or confirmed `--confirm` submit) MUST retain the SQLite cache row until TTL expiration; `publishGoodsFromLink()` MUST NOT automatically clear the cache on success.
- Explicit `acquisition.clearCache()` remains available on `SourceAcquisition` for direct callers; when called explicitly, cleanup failure adds `source_cache_cleanup_failed` through the reserved warnings channel without turning success into failure.
- Fixture mode MUST NOT read or write the live `goods_publish_source_cache` SQLite table (`createNullSourceGoodsCache`).

### 9.4 Validation & Error Matrix

| Condition | Result |
| --- | --- |
| cache row missing | live source scrape |
| cache row expired (`expires_at <= now`) | delete expired row, treat as miss, live scrape refreshes row |
| invalid key, JSON, row/payload version, goods ID, reference price, properties, SKU preview, SKU, or required fields | treat as miss in fetcher (`E_SOURCE_CACHE_*` / `E_SOURCE_CACHE_KEY` in direct store); live scrape may replace it |
| invalid `sourceCacheTtlMs` / `ttlMs` | `E_CONFIG_INVALID` before cache/command use |
| cache read SQLite/validation error | redacted warning, then live scrape |
| live source scrape fails | no cache write |
| cache write fails after valid scrape | continue current publish with live data |
| category/form/draft/submit fails | keep cache row for retry (within TTL) |
| verified draft save or `--confirm` submit succeeds | retain cache row in SQLite until TTL expiry; zero `clearCache` call |
| explicit `clearCache()` fails | return success plus `source_cache_cleanup_failed` |

### 9.5 Good / Base / Bad Cases

- Good: scrape succeeds, form save fails or succeeds, retry within 3-day TTL reuses SQLite cache without cooldown/proxy/browser work; retry after TTL misses and scrapes fresh data.
- Base: cache is absent, live scrape and publish succeed, and the cached row stays available in SQLite until TTL expiration.
- Bad: delete the cache immediately after scrape or publish success, leave stale rows unbounded forever without TTL, or read/write live SQLite cache in fixture mode.

### 9.6 Tests Required

- Cache unit (`test/services/goods-publish-source-cache.test.js`): SQLite round-trip, whitelist projection, `cached_at`/`expires_at`, 3-day default TTL & exact TTL expiration/deletion on `read()`, opportunistic expired-row pruning on `write()`, overwrite TTL refresh, v3/malformed payload rejection (`E_SOURCE_CACHE_INVALID`), numeric key safety (`E_SOURCE_CACHE_KEY`), and invalid `ttlMs` (`E_CONFIG_INVALID`).
- Fetcher/runtime tests: TTL expiration integration in `SourceProductFetcher`, explicit `clearCache()` failure handling, and `composeCommandRuntime` wiring `runtimeConfig.sourceCacheTtlMs` + `clock.now` into live `sourceFetcher`.
- Service/port unit: cache hit occurs before cooldown/proxy/consumer Context; downstream failure and verified draft/--confirm submit success both retain cache and make zero `clearCache` calls; retry within TTL reads once and does not scrape twice.
- Failure unit: cache read/write errors and pre-seeded remove faults do not block publish or alter `warnings`.
- Fixture/contract regression: fixture mode leaves `goods_publish_source_cache` empty (`0` rows) and single-line JSON envelope remains unchanged.

### 9.7 Wrong vs Correct

#### Wrong

```js
const result = await fillAndSaveOrSubmit(source);
await acquisition.clearCache(warnings, ctx.log); // wipes valid cache needed for follow-up/republish within TTL
return result;
```

#### Correct

```js
const source = await sourceCache.read(goodsId) ?? await scrapeAndCache(goodsId);
const result = await fillAndSaveOrSubmit(source); // retained in SQLite until TTL expiry
return result;
```

## 10. Scenario: Structured SKU Assembly And Draft Verification

### 10.1 Scope / Trigger

Use this contract when changing source-page SKU extraction, per-SKU pricing, merchant specification ID resolution (`resolveApiSpecIds`), API edit payload assembly (`buildApiEditPayload`), pre-write payload guard (`draft-guard.js`), or post-save draft-detail verification. These layers form one write-safety boundary and MUST be changed together when their schema changes.

### 10.2 Signatures

```js
normalizeSourceSkuSnapshot(rawSource) -> {
  complete,
  issues,
  sourceReferencePriceCents,
  skuDimensions: [{ name, values: [{ id, text }] }],
  skus: [{ sourceSkuId, specValues, sourcePriceCents, sourceNormalPriceCents, stock, thumbUrl }],
}

raw PDD SKU price fields:
  groupPrice: yuan decimal -> sourcePriceCents
  normalPrice: yuan decimal -> sourceNormalPriceCents

raw PDD goods reference-price field:
  linePrice: yuan decimal -> sourceReferencePriceCents

// src/services/goods-publish/draft-planner.js & draft-guard.js
buildPricingPlan(source) -> {
  marketPrice,
  skuPricing: [{ sourceSkuId, specValues, groupPrice, singlePrice, stock }],
}

planPreDraftPublish(source, { fullCountDiscountRate, pricingConstraints }) -> {
  source, skuPreviewPlan, pricingPlan, pricingValidation, fullCountDiscount,
}

prepareEditPayload(postData, options) -> {
  body, postData, validation,
}

validateDraftEditPayload(body, {
  expectedCostTemplateId,
  expectedSkuPricing,
  expectedPropertyPlan,
  expectedSkuPreviewPlan,
}) -> { ok, issues, summary: {
  gallery_count, goods_property_count, sku_count, sku_thumb_count
} }

normalizeDraftDetailResponse(response) -> {
  available,
  data,
  observation,
}

verifyDraftDetail(response, options) -> {
  ok, issues, skipped, warnings, observation,
}
```

### 10.3 Contracts

- Runtime source traversal MUST be bounded (depth, visited objects, dimension/value/SKU counts), require the requested `goods_id`, and prefer an exact target candidate with a non-empty SKU array. A recommendation product or array position is never a valid substitute.
- Runtime extraction MUST run in the page main world and inspect both `window.rawData` and bounded React expando roots. Recognized MobX observable-value wrappers may be unwrapped through `.value`; MobX observable arrays must be copied through their iterator instead of relying only on `Array.isArray()`.
- PDD SKU specifications may arrive as `specs[].spec_key/spec_value`. When the parent dimension arrays contain only numeric IDs, dimensions MUST be derived from the complete per-SKU specification records. A detached exact-target SKU set may replace the parent array only when its unique SKU count exactly covers the non-empty parent SKU count.
- Raw PDD `groupPrice` and `normalPrice` are yuan values, whether encoded as strings or numbers. Normalization MUST accept only unsigned decimal values with at most two fractional digits and convert them exactly to integer cents; raw integer `15` means 15 yuan / 1500 cents. Already-normalized `sourcePriceCents` and `sourceNormalPriceCents` remain integer-cent fields and MUST NOT be multiplied again.
- Every source SKU requires both a positive `sourcePriceCents` and a positive `sourceNormalPriceCents`. Draft group price MUST equal `sourcePriceCents / 100`, and draft single price MUST equal `sourceNormalPriceCents / 100`; neither sale price may receive a markup multiplier.
- The source goods top-level `linePrice` is a yuan value and MUST be normalized exactly to the stable integer-cent field `sourceReferencePriceCents`. Draft reference/market price MUST equal `sourceReferencePriceCents / 100`. Per-SKU `marketPrice` is not this contract (the observed target value was `0`) and MUST NOT be used as a fallback.
- `sourceReferencePriceCents` MUST be positive and strictly greater than every SKU `sourceNormalPriceCents`. Missing, non-positive, malformed, or non-strict values make the source snapshot incomplete before merchant draft creation. The previous `group price * 1.8` derivation MUST NOT be restored.
- Multi-SKU completeness requires explicit, unique `specValues`, a positive integer price in cents, and non-negative integer stock for every SKU. Stock `0` is valid and MUST NOT become missing/default stock.
- A generic “open in app” banner is only supporting evidence of masking when the structured SKU snapshot is incomplete. It MUST NOT override an exact-target snapshot that already passes price, stock, dimension, and combination validation.
- Missing structured SKU evidence MUST fail before `openDraft()` with `E_SOURCE_SKU_UNAVAILABLE`; no unified minimum price, guessed Cartesian order, or magic inventory is allowed.
- `normalizeSourceSkuSnapshot` MUST preserve upstream `source.limitIssues` (`sku_dimension_limit_exceeded`, `sku_dimension_value_limit_exceeded`, `source_sku_limit_exceeded`) into `skuSnapshot.issues` even when grouped dimensions stay within per-dimension caps (such as flat `options` > 2000). In `classifySourceObservation`, SKU limit overflow MUST be classified after `empty_shell` and before `consumer_degradation` (`priceMasked` / empty `decodedSkuCount && !skuText`), returning `kind: 'invalid'` with `E_SOURCE_SKU_UNAVAILABLE` so overflowed observations never wipe consumer auth.
- Merchant specification dimensions MAY be resolved only through verified `draft-contract.js` role classification (`color` / `size`) and `resolveApiSpecIds()` (reusing template `spec_module` and falling back to `query/spec/by/name` / `query/spec/name/list`). Specification values MUST match normalized values, including safe unit normalization such as `110cm` to `110`; index order is not a fallback and ambiguous/unsupported custom dimensions fail closed before `action/edit`. After `create_new` and template loading, `resolveApiSpecIds()` rejects collisions in normalized values (e.g. `110` and `110cm`) or merchant `spec_id` within a dimension before media upload (`sku_spec_value_unmapped`). The payload builder and strict guard reject duplicate full SKU ID combinations before `action/edit` (`sku_combination_duplicate`).
- Outbound SKU pricing (`multi_price`, `price`, `market_price`, plus required `*_in_yuan` string fields) and stock MUST be built directly from verified `pricingPlan.skuPricing` entries in `buildApiEditPayload()`; missing or mismatched combinations fail closed before `action/edit`.
- Detail images use `api-media-uploader.js` (`get_signature` + `file.pinduoduo.com/v3/store_image`, max 100 with `detail_image_truncated`). Partial upload emits a warning. Zero successes or invalid addresses in the successful upload list stop the edit. The same successful uploads feed `action/edit` type 2 entries, one single-image floor each in `decoration/commit/save`, and both readback expectations.
- Check `gallery` before edit and `galleries` on available detail readback against uploaded URLs separately for carousel (1) and detail (2). Compare normalized URL identities with multiplicity, ignoring query, fragment and order. A missing carousel, a dropped detail (`detail_gallery_dropped`), substitutions and invalid URL types fail closed. Available decoration readback must match the detail images with one non-empty `img_url` per image floor.
- Before calling `GOODS_PUBLISH_EDIT_DRAFT` (`action/edit`), `prepareEditPayload(..., { strictPayload: true })` / `validateDraftEditPayload` MUST verify title, non-empty `gallery`, the selected cost template, the exact SKU count/combinations, positive prices, and non-negative stock. Failure aborts before any edit request and exposes only issue codes plus counts.
- Reject unsupported or duplicate dimension roles before any spec lookup. Match each structured SKU `spec_name` as a whole, including sizes such as `165/88A`. Forward pricing validation warnings once in `meta.warnings`.
- Draft-detail HTTP/business failure, `result=null`, or an unavailable result produces `draft_verification_unavailable`; it MUST NOT produce `title_empty`, `no_images`, or `no_cost_template`. A successful normalized detail object with genuinely missing fields still fails strict verification.
- `draftOnly` remains the default. Submit may run only after source, spec resolution, media upload, edit-payload guard, save-response, decoration verification, and any available strict detail validation have passed.
- Source diagnostic errors/logs may expose counts and stable issue codes, but MUST strip query parameters such as consumer `uin`; record only a non-sensitive pathname when page location is needed.

### 10.4 Validation & Error Matrix

| Condition | Result |
| --- | --- |
| target source has no complete structured SKU snapshot | `E_SOURCE_SKU_UNAVAILABLE` before merchant draft creation |
| `source-scraper` emits `limitIssues` overflow (including flat `options` > 2000 with grouped values <= 200), even if `priceMasked` or `decodedSkuCount === 0 && !skuText` | `kind: 'invalid'` with `E_SOURCE_SKU_UNAVAILABLE` (precedes `consumer_degradation`, preserving consumer auth) |
| source `groupPrice`/`normalPrice` is missing, non-positive, currency-formatted, or has more than two decimals | issue `sku_price_invalid` / `sku_normal_price_invalid`; fail before merchant draft creation |
| source `linePrice` is missing, non-positive, currency-formatted, or has more than two decimals | issue `source_reference_price_invalid`; fail before merchant draft creation |
| normalized reference price is not strictly greater than the maximum SKU single-buy price | issue `source_reference_price_not_above_single`; fail before merchant draft creation |
| React state only exposes an empty/reduced parent SKU array | fail closed unless a complete exact-target detached set covers the same SKU count |
| SKU dimensions/count/combination duplicate or mismatch | fail closed; no guessed ordering/defaults |
| unsupported merchant specification dimension or unmapped `spec_id` | `E_BUSINESS` (`sku_spec_dimension_unmapped` / `sku_spec_value_unmapped`) before `action/edit` |
| detail-image upload all failed or `decoration/commit/query/V2` confirms dropped floors | `E_BUSINESS` (`detail_decoration_verification_failed` on floor drop), never submit |
| draft edit payload title/gallery/template/SKU invalid | fail closed in `prepareEditPayload` before calling `action/edit` |
| platform save response unsuccessful | `E_BUSINESS`, never submit |
| detail query business/transport/result unavailable | warning `draft_verification_unavailable`, no false field-empty issues |
| detail query succeeds and confirms a required field missing | strict `E_BUSINESS`, never submit |

### 10.5 Good / Base / Bad Cases

- Good: exact target source has `linePrice="59"`; each SKU has `groupPrice="14.7"`, `normalPrice="25.8"`, and stock `0` or greater. Normalization produces reference/group/single prices 5900/1470/2580 cents, and the draft writes `59.00`/`14.70`/`25.80` without a multiplier.
- Base: a true single-SKU source has `specValues: {}` plus a positive `linePrice` strictly above its `normalPrice`, and still fills/read-backs stock, group price, single price, and reference price through the same row contract.
- Bad: derive reference price as group price times `1.8`, use per-SKU `marketPrice=0`, use the DOM minimum price for every SKU, or assign inventory `999`.

### 10.6 Tests Required

- Normalizer unit: yuan decimals and raw integer yuan to exact cents, explicit cent fields without reconversion, `linePrice -> sourceReferencePriceCents`, missing/non-positive/non-strict reference price, invalid fractional/currency values, required normal price, explicit multi-SKU mapping, stock zero, missing mapping/stock, duplicate combinations, and traversal/size limits.
- Runtime adapter unit: MobX wrapper/iterable arrays, `spec_key/spec_value`, exact-target detached SKU coverage, recommendation exclusion, generic APP banner with complete structured data, and query-parameter redaction.
- Pricing unit: exact source group/single/reference price propagation without markup, reference price strictly above every single price, different per-SKU prices, stock zero, invalid price/normal-price/reference-price/stock, duplicate and missing specification mappings.
- Spec & payload unit (`test/adapter/api-payload-builder.test.js`): role classification, `spec_module` reuse and `query/spec/*` lookup, `cm` normalization, `*_in_yuan` formatting, single-SKU and multi-SKU payload assembly, and fail-closed ambiguous mapping.
- Media uploader unit (`test/adapter/api-media-uploader.test.js`): signature fetch, `file.pinduoduo.com/v3/store_image` upload, deterministic order, partial completion warnings, all-failed stop, and temp cleanup.
- Draft guard unit (`test/services/draft-guard.test.js`): invalid outgoing SKU/gallery/template payload fails closed before `action/edit` with sanitized issue codes and counts only.
- Detail regression: nested success, flat success, business failure, `result=null`, transport failure, true missing fields, and cost-template mismatch.
- Fixture: structured multi-SKU fixture, draft-only never submits, JSON envelope remains one line.
- Real verification: one non-`--confirm` run, then read-only browser cross-check of title, images, template, every specification combination, prices, and stock.

### 10.7 Wrong vs Correct

#### Wrong

```js
const price = readDisplayedMinimumPrice(page);
for (const row of skuRows) {
  await row.inputs[0].fill(price);
  await row.inputs[1].fill(price);
}
const groupPrice = sourcePrice * 1.02;
const singlePrice = sourcePrice * 1.15;
collectDraftIssues(detailResponse.result); // even when success=false/result=null
```

#### Correct

```js
const projected = projectBoundedMainWorldState({
  roots: [window.rawData, ...reactExpandoRoots],
  unwrapRecognizedMobxValues: true,
  requireExactGoodsId: true,
});
const source = normalizeSourceSkuSnapshot(projected);
if (!source.complete) throw sourceSkuUnavailable(source.issues);

const pricing = buildPricingPlan(source);
// groupPrice === sourcePriceCents / 100
// singlePrice === sourceNormalPriceCents / 100
// marketPrice === sourceReferencePriceCents / 100
// sourceReferencePriceCents came from top-level linePrice, never SKU marketPrice or a multiplier
const rawPayload = buildApiEditPayload({
  draft, source, pricingPlan: pricing, fullCountDiscountRate, costTemplateId,
  propertyPlan, template, specResolution, uploadedCarousel, uploadedDetail, uploadedSkuPreviewPlan,
});
const prepared = prepareEditPayload(rawPayload, {
  expectedCostTemplateId,
  expectedSkuPricing: pricing.skuPricing,
  expectedPropertyPlan,
  expectedSkuPreviewPlan,
  strictPayload: true,
}); // throws before action/edit when invalid

const detail = normalizeDraftDetailResponse(detailResponse);
if (!detail.available) warnings.push('draft_verification_unavailable');
```

## 11. Scenario: Structured Properties And SKU Color Preview Images

### 11.1 Scope / Trigger

Use this contract when changing consumer `goodsProperty` projection, merchant property-template matching, `property-handlers.js`, dynamic property convergence (`api-dynamic-properties.js`), SKU `thumbUrl`, color preview upload (`api-media-uploader.js`), or the draft edit payload. These fields form one cross-layer write-safety boundary.

### 11.2 Signatures

```js
normalizeSourceGoodsProperties(raw) -> [{
  name, values, refPid, referenceId,
}]

buildInitialPropertyPlan(goodsProperties, merchantTemplate) -> {
  ok, issues, warnings, skippedCount, propertysTid,
  plan: [{
    templateModuleId, templatePid, pid, refPid, name,
    required, important, controlType, valueType, chooseMaxNum,
    values: [{ vid, value }],
  }],
}

reconcileDynamicTemplate({
  sourceProperties, baseTemplate, mappedTemplatePids, candidateTemplate,
}) -> {
  ok, converged, issues, template, propertyPlan, addedPlan, nextMappedTemplatePids,
}

buildSkuPreviewPlan({ skuDimensions, skus }) -> {
  ok, issues,
  plan: [{ merchantColor, sourceImageUrl }],
}

readApiDynamicPropertyTemplate({
  catId, currentTemplate, currentPlan, fetchTemplateWithProperty, mergeTemplate,
}) -> {
  ok, issues, template,
}

uploadSkuPreviewsViaApi(previewPlan, mediaOpts) -> [
  { merchantColor, sourceImageUrl, uploadedUrl },
]

validateDraftEditPayload(body, {
  expectedPropertyPlan,
  expectedSkuPreviewPlan,
}) -> { ok, issues, summary }
```

The merchant template source is the same-origin internal endpoint
`GET /draco-ms/mms/template/mall` (and `POST /draco-ms/mms/template/with/property` for dynamic convergence); neither is a public stable Open API.

### 11.3 Contracts

- Consumer traversal MUST project bounded structured `goodsProperty` and per-SKU `thumbUrl` only from the exact target goods object. Detail text is diagnostic and MUST NOT become an attribute fallback.
- Missing structured properties or a complete one-image-per-color preview plan MUST fail before `openDraft()`.
- The merchant template normalizer MUST accept both the direct template object and the live success envelope `{ success: true, error_code: 1000000, result: template }`. A failed envelope or missing `result.modules` remains invalid. `propertysTid` comes from the template root `id`, not a module ID.
- A `control_type=0` free-input property MAY omit its candidate `values`; enumerated `control_type=1` properties still require candidate values. The plan MUST retain `controlType`, `valueType`, and `chooseMaxNum` so outbound encoding and payload validation use the same machine contract.
- Template `required` comes only from `required === true`; `important` comes only from `is_important === true`.
- Property matching order is unique non-empty `refPid`, then unique exact normalized full name. The only production one-to-many alias is `面料/材质 -> [面料俗称, 材质, 材质成分]`; each target and its candidate value MUST still be unique in the current category template. When a direct source property targets one of those template properties, the direct source property takes precedence over the alias. If the initial template exposes only one target, map only that target until dynamic template convergence reveals additional targets. No contains/edit-distance/pinyin/index/first-option fallback is allowed.
- Values match unique exact normalized template candidates first (normalizing NFKC, whitespace, and Unicode dash variants). `棉/棉` collapses to `棉` when every non-empty slash segment is identical. Only when exact match fails on `面料/材质` with a two-segment `fabric/material` value may segment 0 match `面料俗称` and segment 1 match `材质`/`材质成分` uniquely. A property is atomic: no partial value fill.
- For `control_type=18` (`材质成分` / `IngredientList`), percentages are optional when omitted on all selected entries; never fabricate `100%` from range text such as `95%及以上`. When source values supply explicit percentages (e.g., `棉 95%`, `氨纶 5%`), every entry MUST carry a valid percentage in `(0, 100]` (at most 1 decimal place, exact integer tenths summing to `1000`), otherwise the property fails closed.
- Unmapped `required` properties stop before media upload and draft save. Unmapped `important` or optional properties are skipped and add one `property_mapping_partial` warning.
- Merchant attributes MAY be dependency-driven (e.g., `面料俗称=棉` revealing `材质` and required `成分含量`). Dynamic convergence runs `readApiDynamicPropertyTemplate` via `POST /draco-ms/mms/template/with/property`, passing the currently encoded `property_list` and strictly merging newly returned template properties into the base template (`reconcileDynamicTemplate`, maximum five rounds) until no new mapped `templatePid` entries appear.
- Run the dynamic stabilization loop after every initial property plan, not only when `skippedCount > 0`; a newly revealed required property may exist even when all source properties initially matched. Shape drift, conflicting definitions, or template ID mismatch MUST fail closed as `dynamic_property_template_invalid`; failure to stabilize within five rounds fails as `dynamic_property_template_unstable`.
- SKU previews group by the unique color/flower dimension (`resolvePreviewColorDimension`). All SKUs of one color MUST resolve to one URL, and different colors MUST NOT share a URL.
- All preview files MUST download via `image-handler.js` (`downloadImagesToTemp`) and upload strictly all-or-nothing via `api-media-uploader.js` (`uploadSkuPreviewsViaApi`). Temp files MUST be cleaned in `finally`. Each color's uploaded URL is written to both `skus[].thumb_url` and the corresponding color `spec_module` entry's `img_url`.
- Size charts stay disabled without UI interaction. Follow §15.3 for disabled record creation and fallback. Keep `is_size_spec_sync_detail: 0` in both cases.
- Before calling `GOODS_PUBLISH_EDIT_DRAFT` (`action/edit`), `prepareEditPayload(..., { strictPayload: true })` / `validateDraftEditPayload` MUST verify that `goods_properties` matches every planned platform ID/value and each matched `skus[].thumb_url` exactly equals the in-memory uploaded URL for that SKU color. For enumerated `controlType=1` values, exact platform IDs plus `vid` are authoritative; for `controlType=18` ingredient values, exact platform IDs, `vid`, and `table_info_dto.table_value_list[0].value` (empty/null when omitted, exact numeric match when explicitly planned) are authoritative; free-input values require exact normalized text. Errors/logs expose only issue codes and counts, never image URLs or raw template responses.

### 11.4 Validation & Error Matrix

| Condition | Result |
| --- | --- |
| no bounded structured source properties | `source_properties_missing`, fail before draft creation |
| no color dimension, missing color image, or same-color image conflict | stable `sku_preview_*` issue, fail before draft creation |
| malformed/empty merchant template | `property_template_invalid`, no fallback |
| successful template envelope with `result.modules` | unwrap `result`; use root `result.id` as `propertysTid` |
| enumerated property has no candidates | `property_template_invalid`; free-input property may omit candidates |
| required property unmapped | `required_property_unmapped`, no draft write |
| important property unmapped | skip the property (non-blocking); `property_mapping_partial` warning |
| optional property/value unmapped | skip the property; warning `property_mapping_partial` |
| `template/with/property` reveals a new dependent property | strict merge into template, re-plan, iterate up to 5 rounds |
| dynamic template conflicts, has invalid shape, or mismatches ID | `dynamic_property_template_invalid`, no save |
| dynamic mapping does not stabilize within five rounds | `dynamic_property_template_unstable`, no save |
| unsupported property `control_type` | fail closed with `unsupported_control_type` / `property_control_type_unsupported` |
| incomplete preview download/upload | `E_BUSINESS`, no save; detail contains no URL |
| outgoing property IDs/value mismatch | fail closed in `prepareEditPayload` with `goods_property_mismatch` before `action/edit` |
| final SKU thumb missing/mismatch | fail closed in `prepareEditPayload` with `sku_thumb_url_missing` / `sku_thumb_url_mismatch` before `action/edit` |

### 11.5 Good / Base / Bad Cases

- Good: 18 SKUs across gray/blue/yellow and six sizes preserve three unique `thumbUrl` values; `template/with/property` converges dependent properties, all mapped properties plus three uploaded color previews pass `prepareEditPayload`, `action/edit`, and independent readback (`query/commit/detail` + `template/mall`).
- Base: all SKUs of one declared color reuse one source thumbnail and one merchant-uploaded URL; categories without dynamic dependencies converge on round 1.
- Bad: hard-code one category's full attribute list, pick the first candidate, derive properties from detail text, or bypass `prepareEditPayload` before `action/edit`.

### 11.6 Tests Required

- Source/normalizer/cache unit: exact-goods bounded projection, `thumbUrl` preservation, flat payload round-trip, legacy-version/wrapped-envelope rejection, malformed properties and preview conflicts.
- Property handler & mapper unit (`test/services/property-handlers.test.js`, `test/services/draft-planner.test.js`): direct/live-envelope template shapes, root template ID, free-input without candidates, unique refPid, exact name, explicit fabric one-to-many alias, slash collapse, multi-value limits, `control_type=18` tenths summing to 1000, unsupported `control_type`, duplicate candidates, required failure, important/optional atomic skip, and template drift.
- Dynamic-template & API editor unit (`test/adapter/merchant-draft-editor.test.js`): `template/with/property` convergence, strict merge, ID/shape conflict rejection, non-convergence after 5 rounds, and final full-plan validation.
- Media uploader unit (`test/adapter/api-media-uploader.test.js`): strict all-or-nothing color preview upload, top-level store-image `url`, temp cleanup in `finally`, and URL-free error detail.
- Draft guard unit (`test/services/draft-guard.test.js`): missing/mismatched `goods_properties` and exact `thumb_url` fail closed before `action/edit`.
- Real E2E: cache-only source, no `--confirm`, no consumer source request, draft status, mapped property rows read back via `template/mall?catId=&goodsCommitId=&goodsId=`, three color previews, and unchanged 18-SKU pricing/stock.

### 11.7 Wrong vs Correct

#### Wrong

```js
sku.thumb_url = source.skus[skuIndex].thumbUrl; // raw consumer URL without merchant upload
await runEndpoint(page, GOODS_PUBLISH_EDIT_DRAFT, { payload: unvalidatedPayload }, ctx);
```

#### Correct

```js
const propertyPlan = buildInitialPropertyPlan(source.goodsProperties, merchantTemplate);
if (!propertyPlan.ok) throw propertyMappingError(propertyPlan.issues);

const { template: convergedTemplate, propertyPlan: convergedPlan } = await convergeDynamic({
  sourceProperties: source.goodsProperties,
  initialTemplate: merchantTemplate,
  initialPlan: propertyPlan,
  readDynamicTemplate: (currentTemplate) => readApiDynamicPropertyTemplate({
    catId, currentTemplate, currentPlan: latestPlanEntries, fetchTemplateWithProperty, mergeTemplate,
  }),
});

const uploadedPreviewPlan = await uploadSkuPreviewsViaApi(previewPlan.plan, mediaOpts);
const rawEditPayload = buildApiEditPayload({
  draft, source, pricingPlan, fullCountDiscountRate, costTemplateId,
  propertyPlan: convergedPlan.plan, template: convergedTemplate,
  specResolution, uploadedCarousel, uploadedDetail, uploadedSkuPreviewPlan: uploadedPreviewPlan,
});
const prepared = prepareEditPayload(rawEditPayload, {
  expectedCostTemplateId: costTemplateId,
  expectedPropertyPlan: convergedPlan.plan,
  expectedSkuPreviewPlan: uploadedPreviewPlan,
  expectedSkuPricing: pricingPlan.skuPricing,
  expectedFullCountDiscountRate: fullCountDiscountRate,
  strictPayload: true,
});
await runEndpoint(page, GOODS_PUBLISH_EDIT_DRAFT, {
  goods_commit_id: draft.goodsCommitId, goods_id: draft.goodsId, payload: prepared.body,
}, endpointCtx);
```

## 12. Scenario: Full-Count Discount Configuration

### 12.1 Scope / Trigger

Use this contract when changing `fullCountDiscountRate`, API edit payload discount serialization (`two_pieces_discount`), or draft edit/detail validation.

### 12.2 Signatures

```text
config/config.example.json: fullCountDiscountRate = 0.95
PDD_FULL_COUNT_DISCOUNT_RATE=<0.50-0.99|50-99>
```

```js
fullCountDiscountPayloadValue(discountRate) -> integer // 50..99

validateDraftEditPayload(body, {
  expectedFullCountDiscountRate,
})
```

Verified mapping:

```text
runtime 0.88 -> request two_pieces_discount: 88
runtime 0.95 -> request two_pieces_discount: 95
```

### 12.3 Contracts

- Runtime configuration is owned by `src/infra/config.js`; service/adapter MUST NOT read `process.env` or copy the default.
- `buildApiEditPayload()` MUST write `two_pieces_discount = fullCountDiscountPayloadValue(fullCountDiscountRate)` (`fullCountDiscountRate * 100` as an integer in `[50, 99]`).
- Before calling `GOODS_PUBLISH_EDIT_DRAFT`, `prepareEditPayload` / `validateDraftEditPayload` MUST verify `two_pieces_discount` equals `fullCountDiscountRate * 100`. Missing or mismatched values fail closed before any write request.
- When draft detail includes `two_pieces_discount` (or its camel-case variant), it MUST match the configured value. A successful detail response may omit this field; the already-validated save request remains authoritative in that case. Unavailable detail keeps the existing `draft_verification_unavailable` warning contract.
- Invalid configuration or payload drift MUST fail closed; do not silently use the platform default.

### 12.4 Validation & Error Matrix

| Condition | Result |
| --- | --- |
| config absent from override layers | baseline `0.95` |
| decimal/percentage form in range and integer-percent precision | normalized `0.50-0.99` runtime value |
| invalid range, syntax, or precision | `E_CONFIG_INVALID` before draft writes |
| request field missing/mismatched | fail closed in `prepareEditPayload` with `full_count_discount_missing` / `full_count_discount_mismatch` |
| detail omits the discount field | keep the request-side result; do not report a missing-field failure |
| detail includes a mismatched discount field | strict verification fails with `full_count_discount_mismatch` |

### 12.5 Good / Base / Bad Cases

- Good: runtime `0.88` writes `two_pieces_discount: 88` in `buildApiEditPayload` and passes strict pre-write and detail verification.
- Base: no override uses baseline `0.95` and writes request value `95`.
- Bad: read `process.env.PDD_FULL_COUNT_DISCOUNT_RATE` directly in service/adapter or omit `expectedFullCountDiscountRate` from `prepareEditPayload`.

### 12.6 Tests Required

- Config unit: baseline, decimal/percentage normalization, boundaries, precision, and invalid values.
- Payload & guard unit: exact `two_pieces_discount` serialization plus missing/mismatch pre-write failure; detail omission is tolerated, while a returned mismatch fails verification.
- Service/editor unit: configured `fullCountDiscountRate` propagates to `buildApiEditPayload`, `prepareEditPayload`, and `verifyDraftDetail`.

### 12.7 Wrong vs Correct

#### Wrong

```js
const raw = process.env.PDD_FULL_COUNT_DISCOUNT_RATE || '0.95';
payload.two_pieces_discount = Number(raw) * 100; // bypasses config validation and draft-guard
```

#### Correct

```js
const rate = ctx.runtimeConfig.fullCountDiscountRate;
const rawPayload = buildApiEditPayload({ ...args, fullCountDiscountRate: rate });
const prepared = prepareEditPayload(rawPayload, {
  strictPayload: true,
  expectedFullCountDiscountRate: rate,
});
```

## 13. Scenario: Structured Source File Input

### 13.1 Scope / Trigger

Use this contract when changing `goods publish --source-file`, `src/services/goods-publish/source-file-reader.js`, or `src/infra/json-file.js` (`readBoundedJsonStream`).

### 13.2 Signatures

```text
pdd goods publish <--url <url>|--source-file <file.json|->> [--cost-template <id>] [--confirm]
```

```js
publishGoods(ctx, { url, sourceFile }, { draftOnly, costTemplateId, cwd, stdin }) -> {
  data: PUBLISH_VIEW_FIELDS,
  warnings,
}
```

### 13.3 Contracts

- `goods publish --source-file <file|->` and `--url <url>` are mutually exclusive and one is required (`E_USAGE`).
- `--source-file` reads a bounded UTF-8 `.json` file (`<= 1 MiB`) or reads UTF-8 JSON (`<= 1 MiB`, BOM tolerated, raw byte chunks / `Uint8Array` supported, and honoring `ctx.signal` abort/timeout without blocking) from `stdin` when given `-`. Its top-level value MUST be a flat structured source object (containing numeric `goodsID` and passing `normalizeSourceForCache` write-safety validation) at `prepare_source` before `cost_template` and `openDraft`, and triggers zero consumer auth, cooldown, proxy, browser, or SQLite source-cache side effects.

### 13.4 Validation & Error Matrix

| Condition | Result |
| --- | --- |
| `goods publish` missing or conflicting `--url` and `--source-file` | parse-time `E_USAGE` (`ExitCodes.USAGE`) |
| `--source-file` file missing/unreadable, stdin stream error, or malformed/oversize/wrapped/incomplete | `E_SOURCE_FILE_IO` / `E_SOURCE_FILE_INVALID` (`ExitCodes.USAGE`, `detail.stage = 'prepare_source'`) before `cost_template` |

### 13.5 Tests Required

- `json-file` unit (`test/infra/json-file.test.js`): `readBoundedJsonStream` valid JSON/BOM, maxBytes limit, invalid UTF-8, malformed JSON, and stream error mapping.
- `SourceProductFetcher` unit/port tests: `prepareFromFile` (flat object, `-` stdin stream, invalid/wrapped rejection, zero consumer/cache side effects) and accurate `acquisition.cached` across cache hit, write success, and write failure.
- `goods-publish` service tests: `--source-file` end-to-end and pre-draft failures.
- Runtime tests (`command-runtime.test.js` / `env.test.js`), Fixture E2E (`goods-publish.e2e.test.js` including `--source-file -` piped stdin), `data-contract-v2`, and `command-docs`.

## 14. Scenario: API-First Draft Opening And Category Qualification

### 14.1 Scope / Trigger

Use this contract when changing `openDraft` in `src/adapter/goods-publish/merchant-draft-editor.js` or the category/draft-creation endpoints in `src/adapter/endpoints/goods-publish.js`.

### 14.2 Contracts

- Live `createLiveMerchantDraftEditor` opens merchant drafts exclusively via signed `page-api` calls on `PDD_HOME` (`mmsRequestClient`) without navigating to `/goods/category` or `/goods/goods_add/index`. The legacy UI draft-opening path has been retired.
- `openDraft` MUST validate a positive safe integer `catId`, call `GOODS_PUBLISH_CATEGORY_DETAIL` (`invalidQualification === false` and contiguous positive `catIds`/non-blank `cats` ending at `catId`; `null`/missing emits `reason: 'qualification_missing'`) and `GOODS_PUBLISH_CATEGORY_IS_OPEN` (`{ catIdList: [catId] }` -> `open === true`, else `E_BUSINESS` `category_not_open_to_mall`) before calling `GOODS_PUBLISH_CREATE_DRAFT` (`edit/commit/create_new`).
- After `GOODS_PUBLISH_CREATE_DRAFT` returns `{ goodsCommitId, goodsId }`, `openDraft` immediately fetches `GOODS_PUBLISH_TEMPLATE` (`GET /draco-ms/mms/template/mall?catId=&goodsCommitId=&goodsId=`) and returns `{ draft, initialTemplate }`.

## 15. Scenario: API-First Publish Pipeline, Property Handler Registry And Spec Role Decoupling

### 15.1 Scope / Trigger

Use this contract when changing `src/adapter/goods-publish/merchant-draft-editor.js`, `src/adapter/endpoints/goods-publish.js`, `src/adapter/goods-publish/property-handlers.js`, `src/adapter/goods-publish/property-template.js`, `src/adapter/goods-publish/api-media-uploader.js`, `src/adapter/goods-publish/api-payload-builder.js`, `src/adapter/goods-publish/api-dynamic-properties.js`, `src/adapter/goods-publish/draft-contract.js`, `src/adapter/goods-publish/image-handler.js`, `src/adapter/goods-publish/source-scraper.js`, `src/services/goods-publish/source-normalizer.js`, or `src/services/goods-publish/draft-guard.js`.

### 15.2 Signatures

```text
Single API-first live pipeline (page-api on PDD_HOME; no /goods/category or /goods/goods_add/index):
  category/detail + isOpenToMall
    -> edit/commit/create_new
    -> draco-ms/mms/template/mall (modules + spec_module)
    -> draco-ms/mms/template/with/property (dynamic convergence, <= 5 rounds)
    -> query/spec/by/name / query/spec/name/list (SKU spec IDs)
    -> sizespec/query/class/id/cat + sizespec/query/meta + sizespec/action/post (status: 1 disabled size chart when category supports size spec)
    -> galerie/business/get_signature + file.pinduoduo.com/v3/store_image (api-media-uploader)
    -> buildApiEditPayload (api-payload-builder + property-handlers)
    -> prepareEditPayload / validateDraftEditPayload (draft-guard strict pre-write guard)
    -> glide/mms/goodsCommit/action/edit
    -> decoration/commit/save (decoration_floor_list) + decoration/commit/query/V2 (readback)
    -> query/commit/detail (galleries readback)
    -> [--confirm] edit/commit/submit
```

```js
// src/adapter/goods-publish/property-handlers.js
getPropertyHandler(controlType) -> { controlType, kind, supported, isEnumerated, matchValues, encodeOutbound, matchesOutbound }
encodePropertyPlanOutbound(propertyPlan) -> outboundGoodsProperty[]

// src/adapter/goods-publish/draft-contract.js
SPEC_DIMENSION_ROLES = { COLOR: 'color', SIZE: 'size', CUSTOM: 'custom' }
isStandardSizeToken(value) -> boolean
classifySpecDimensionRole(dimension, options) -> 'color' | 'size' | 'custom'
resolvePreviewColorDimension({ skuDimensions, skus }) -> { ok, issue, dimension, name, source }

// src/services/goods-publish/draft-planner.js
buildMediaComparisonKey(rawUrl) -> string
planPreDraftPublish(source, { fullCountDiscountRate }) -> { source, skuPreviewPlan, pricingPlan, pricingValidation, mediaWarnings }

// src/adapter/goods-publish/api-media-uploader.js
uploadCarouselViaApi(urls, options) -> { uploaded, warnings }
uploadDetailViaApi(urls, options) -> { uploaded, warnings }
uploadSkuPreviewsViaApi(previewPlan, options) -> Array<{ merchantColor, uploadedImageUrl, width, height }>

// src/adapter/goods-publish/api-payload-builder.js & api-dynamic-properties.js
resolveApiSpecIds({ catId, skuDimensions, skus, specModule, querySpecByName, querySpecNameList })
buildApiEditPayload({ draft, source, pricingPlan, fullCountDiscountRate, costTemplateId, propertyPlan, template, specResolution, uploadedCarousel, uploadedSkuPreviewPlan, sizeSpec })
buildDecorationFloorList(uploadedDetailImages)
readApiDynamicPropertyTemplate({ catId, currentTemplate, currentPlan, fetchTemplateWithProperty, mergeTemplate })
```

### 15.3 Contracts

- **Single API-first pipeline**: Live `createLiveMerchantDraftEditor` runs solely through the pure `page-api` pipeline on `PDD_HOME` (`mmsRequestClient`) with abortable write throttling (`write-throttle.js`). Merchant `submitDraft` checks only URL login redirects via `assertNoLoginRedirect` (zero `/home/` DOM scanning), while consumer-side `source-scraper.js` keeps `detectPageRisk`. Legacy DOM/form-fill fallbacks have been retired.
- **Endpoint specs & cache isolation**: All goods-publish endpoints use `strategy: 'page-api'` on `PDD_HOME`. Stateful, readback, and signature endpoints (`GOODS_PUBLISH_TEMPLATE`, `GOODS_PUBLISH_TEMPLATE_WITH_PROPERTY`, `GOODS_PUBLISH_COMMIT_DETAIL`, `GOODS_PUBLISH_QUERY_DECORATION`, `GOODS_PUBLISH_UPLOAD_SIGNATURE`, writes) MUST set `readOnly: false` so `session-read-cache` never returns stale templates, draft details, decoration floors, or cached upload tokens. `GOODS_PUBLISH_UPLOAD_SIGNATURE` MUST redact signature tokens on errors (`redactRaw`).
- **Pre-draft media list guard**: `planPreDraftPublish` compares deduped `buildMediaComparisonKey` URLs (stripping query/hash while preserving full paths such as `.jpeg.a.jpeg`; source URLs remain unmutated). When both lists have length `>= 2` and are exact reverses of each other, it throws `E_BUSINESS` (`detail.issue: 'source_media_lists_reversed'`, safe counts only) at `plan_pre_draft` before draft creation or `--confirm` submit. Otherwise, overlap where `overlapCount / minCount >= 0.5` appends `source_media_lists_overlapping` into `mediaWarnings`, forwarded into `warnings`.
- **Pre-creation category checks**: Before `GOODS_PUBLISH_CREATE_DRAFT`, `openDraft` requires `invalidQualification === false` and a contiguous path of positive category IDs paired with non-blank names ending at the requested `catId`. Only trailing `0`/`null` pairs are padding. `GOODS_PUBLISH_CATEGORY_IS_OPEN` must return `open === true` for `{ catIdList: [catId] }`.
- **Pure-JS image upload**: `api-media-uploader.js` downloads images via `image-handler.js` (`downloadImagesToTemp`), requests upload signatures with `bucket_tag: 'mms-material-img'`, uploads local images directly to `https://file.pinduoduo.com/v3/store_image` via multipart `FormData` (`upload_sign` + `image`), preserves deterministic `sourceIndex` order, records `truncatedCount` on `uploadImageBatch`, cleans up temp files in `finally`, and never exposes raw URLs or upload signatures in errors or logs. Carousel (`max 10`) and detail (`max 100`; note that categories with `detail_gallery_limit: false` show a 50-image editor cap, and `>50` server behavior remains unverified — wire `rules/limit/new` on demand if needed) merge `result.warnings` via `appendUniqueWarnings`, emit `carousel_image_truncated` / `detail_image_truncated` when `truncatedCount > 0` (fixture mode shares `truncateImageUrls` for parity), allow partial uploads with warnings, and fail closed when 0 succeed; SKU color previews are strict all-or-nothing.
- **Unified Property Handler Registry**: `property-handlers.js` owns matching, outbound encoding, and outbound verification for `control_type` `0` (free-text), `1` (enumerated), and `18` (IngredientList, enforcing exact integer tenths summing to `1000` when percentages are explicitly provided). Any other `control_type` maps to the fail-closed `unsupported` handler and emits sanitized drift diagnostics (`unsupported_control_types`, `unmapped_required_names`, `unmapped_important_names`, `drift_reason`, `drifted_properties`, `unresolved_labels`).
- **Template `spec_module` & saved property readback**: `normalizeGoodsPropertyTemplate` preserves optional `specModule` (`moduleId`, `properties[]` with `parentSpecId` and value `specId`/`vid`/`group`) or `null` when absent. `extractSavedTemplateProperties` reads back saved selections from `modules[].propertys[].goods_properties` (mapping `table_info_vo` onto `table_info_dto`) and `spec_module.properties[].goods_properties`.
- **Spec dimension role decoupling & raw spec IDs**: `draft-contract.js` is the single source of truth separating Dimension Name from Dimension Role (`color` / `size` / `custom`). `color` matches `/颜色|花色|色系/` or an unambiguous single non-size, non-size-token dimension with `>= 2` values varying 1-to-1 with SKU `thumbUrl`; `size` matches `/尺码|尺寸|身高|码数|规格/` or a dimension paired with a color dimension whose values are all standard clothing/kids size tokens (covering `参考分类: ["90".."140"]`). `source-scraper.js` and `source-normalizer.js` preserve optional `skuDimensions[].specKeyId`, `skuDimensions[].values[].id`, and `skus[].specValueIds` while remaining backward-compatible with v4 cache payloads lacking those keys. Ambiguous or unsupported `custom` dimensions fail closed (`sku_spec_dimension_unmapped` / `sku_spec_value_unmapped` before `action/edit`).
- **API edit payload & guard**: `buildApiEditPayload` MUST populate integer fen fields (`market_price`, `skus[].multi_price`, `skus[].price`) AND required string yuan fields (`market_price_in_yuan`, `skus[].multi_price_in_yuan`, `skus[].price_in_yuan`), include verified default flags (`check_status`, `is_draft`, `is_pre_sale`, `is_customs`, `country_id`, `origin_country_id`, `processing_charges*`, `groups.community_group_buying: 0`, `size_spec_id`, `is_size_spec_sync_detail: 0`), append `spec_module` entries (with `img_url` on color entries), and omit `validate_message`, `validate_message_v2`, and `crawlerInfo`. Outbound payloads MUST pass `prepareEditPayload(..., { strictPayload: true })` / `validateDraftEditPayload` BEFORE `GOODS_PUBLISH_EDIT_DRAFT` is called.
- **Disabled size chart**: For a populated `size` dimension and `leaf_class_id > 0` from `sizespec/query/class/id/cat`, select a group from `sizespec/query/meta` and post a disabled record via `sizespec/action/post` (`status: 1`, `elements: []`, `pic_url: ""`). With a valid returned ID, pass `size_spec_id`, `size_parent_spec_id` and `is_size_change_casually: 0` to `action/edit` to keep reopened drafts from enabling a blank chart. If the dimension, class, selected group ID or returned record ID is missing, continue with `size_spec_id: null` and omit the two companion fields. Endpoint errors still propagate.
- **Detail decoration**: `GOODS_PUBLISH_SAVE_DECORATION` sends `decoration_floor_list` (not `floor_list`, while `GOODS_PUBLISH_QUERY_DECORATION` returns `floor_list`) with **one `{ type: 'image', content_list: [singleImage] }` floor per detail image** (PDD silently drops `type: 'image'` floors whose `content_list.length > 1`), persists independently of `action/edit`, and is verified via `GOODS_PUBLISH_QUERY_DECORATION` (`decoration/commit/query/V2`) readback (`detail_decoration_verification_failed` on confirmed floor drop, `detail_decoration_verification_unavailable` on transient readback error).
- **Readback verification**: `GOODS_PUBLISH_COMMIT_DETAIL` runs through signed `page-api` (unsigned `fetch` returns `2000000`) and `normalizeDraftDetailResponse` reads `candidate.gallery ?? candidate.galleries ?? []`. When both `detail.sku` and `expectedSkuPricing` are present, `collectDraftIssues` validates SKU count, `multi_price`, `price`, and `quantity_delta ?? quantity` via `validateReadbackSkus`. Because `query/commit/detail.goods_property_list` is always `null`, saved property verification uses `GET /draco-ms/mms/template/mall?catId=&goodsCommitId=&goodsId=`.
- **Dynamic property resolution qualifier**: `POST /draco-ms/mms/template/with/property` (`readApiDynamicPropertyTemplate`) is verified to accept `property_list` and return the normalized template schema on `catId=15068`/`15021`, where no conditional child properties were present; live conditional-child appearance on a category with an actual dependency remains unverified and fails closed on schema drift or unresolved required properties.

### 15.4 Validation & Error Matrix

| Condition | Result |
| --- | --- |
| `category/detail` qualification invalid or missing, incomplete or mismatched hierarchy | `E_BUSINESS` before `create_new` (`category_qualification_invalid`, with `detail.reason: 'qualification_missing'` when `inValid` is not boolean, or `category_hierarchy_missing`) |
| `isOpenToMall` returns false | `E_BUSINESS` (`category_not_open_to_mall`) before `create_new` |
| deduped `carousel` and `detailImgs` (length `>= 2`) are exact reverses | `E_BUSINESS` (`source_media_lists_reversed`) at `plan_pre_draft` before draft creation or `--confirm` submit (no URLs in error) |
| `carousel` and `detailImgs` overlap `>= 50%` (non-reversed) | warning `source_media_lists_overlapping` surfaced in `warnings` |
| carousel `> 10` or detail `> 100` | truncates to limit via `truncateImageUrls` (shared with fixture mode for parity) and emits `carousel_image_truncated` / `detail_image_truncated` alongside merged `result.warnings` |
| `create_new` succeeds without a usable positive `goods_commit_id` or `goods_id` (positive safe integer or `/^[1-9]\d*$/` string) | Endpoint normalization (`parsePositiveId`) raises `E_NETWORK` before template loading |
| unsupported property `control_type` | fail closed with `unsupported_control_type` / `property_control_type_unsupported` |
| unmapped SKU dimension or invalid `spec_id` | `E_BUSINESS` (`sku_spec_dimension_unmapped` / `sku_spec_value_unmapped`) before `action/edit` |
| dynamic template response invalid, ID mismatch, or schema drift | `dynamic_property_template_invalid`, no save |
| mapped dynamic template errors or SKU signature auth/rate limits | preserve the original CLI error and exit code |
| saved template lacks a planned property value or changes a material percentage | `E_BUSINESS` (`saved_goods_property_mismatch`), never submit. Compare `savedProperties.regular` against the final plan using the same handlers as the edit guard |
| mapped specification changed before edit or after save | derive `expectedSpecs` independently from resolved template dimensions and uploaded previews. Compare template IDs, parent/child IDs, value, vid (normalizing saved `spec_module` `vid: 0`/`'0'` to `null` for custom values), group, unit, note and image. Check the saved template even with an empty regular plan. A mismatch stops submission |
| existing draft full edit | check returned goods and commit IDs before writing and on readback. Require complete SKU references and template identities. Compare both image types against the original detail, SKU combinations, prices, stock, sale flags, regular values, material percentages and specifications against the original reads. Report actual endpoint sends on errors via `err.xhrCount` |
| existing draft contains unverified data | refuse unknown gallery types, non-empty file IDs and invalid URLs. Missing or null type defaults to 1. Accept non-empty `custom_goods_properties` only for unique, understood selections mirrored exactly in the same writable spec list (accepting `group_vo: {}` and normalizing `spec_module` `vid: 0`/`'0'` to `null`; non-empty `group_vo` without a valid positive `id` remains rejected). Other shapes require evidence before enabling full edits |
| independent fixture readbacks | `endpoints/<spec.name>.json` may contain `__sequence` with raw pre-edit and post-edit responses consumed per transport. The saved template goes through the endpoint parser. Exercise both 600123 and 100143 regressions without deriving saved responses from outgoing fields |
| strict pre-write `prepareEditPayload` failure | `E_BUSINESS`, zero `action/edit` call, zero URLs in error detail |
| `decoration/commit/query/V2` confirms fewer floors than uploaded | `E_BUSINESS` (`detail_decoration_verification_failed`), never submit |
| `query/commit/detail` returns `galleries` or `sku` | `galleries` normalized into `gallery` for strict verification; when `detail.sku` and `expectedSkuPricing` are present, `validateReadbackSkus` verifies count, `multi_price`, `price`, and `quantity_delta ?? quantity` |

### 15.5 Tests Required

- Property handlers & template unit: `test/services/property-handlers.test.js`, `test/services/draft-planner.test.js`, `test/adapter/goods-publish-endpoints.test.js`.
- Spec role decoupling & raw spec ID unit: `test/services/source-normalizer.test.js`, `test/adapter/goods-publish-source-scraper.test.js`, `test/services/draft-guard.test.js`.
- API uploader, payload builder, write throttle & editor unit: `test/adapter/api-media-uploader.test.js`, `test/adapter/api-payload-builder.test.js`, `test/adapter/write-throttle.test.js`, `test/adapter/merchant-draft-editor.test.js`.
- Regression & fixture E2E: `test/services/goods-publish.test.js`, `test/e2e/goods-publish.e2e.test.js`, `npm run lint` (`knip`).
