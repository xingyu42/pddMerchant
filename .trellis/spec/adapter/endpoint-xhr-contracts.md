# Endpoint and Browser Transport Contracts

## 1. Scope / Trigger

适用于修改 `src/adapter/run-endpoint.js`、`src/adapter/endpoint-client.js`、`src/adapter/endpoints/**`、rate-limit、business error 解析与 endpoint fixture。

### 内部传输退役条件（2026-12-16 已同意，`fetch` / `legacy` 已实施）

对已无生产调用方的内部能力（本次 `fetch` / `legacy` 已按此条件退役），经核实没有外部使用者、现有用户功能与可靠性完整保留、受影响测试逐项独立评审后，可退役。端点目录零命中只说明当前选择情况。仍有调用、保护有效行为或依赖范围未核实时，保留原能力与相应测试。

## 2. Signatures

Endpoint 访问基本链路：

```text
service -> runEndpoint(page, ENDPOINT_SPEC, params, ctx)
  -> endpoint-client resolves page-api / yingxiao-api strategy (unsupported strategies fail closed with E_USAGE)
  -> page-api: reuse the merchant webpack signed request client in main world
  -> yingxiao-api: exchange access token once on mms and POST directly with Anti-Content
  -> readBusinessError checks platform payload
  -> adapter returns payload or throws mapped PddCliError
```

Endpoint spec 最小契约 — real example from `src/adapter/endpoints/goods.js`:

```js
export const GOODS_LIST = {
  name: 'goods.list',
  readOnly: true,
  strategy: 'page-api',
  nav: { url: PDD_HOME },
  apiUrl: '/vodka/v2/mms/query/display/mall/goodsList',
  buildPayload: (params = {}) => ({ /* ... */ }),
  normalize: (raw) => ({ /* ... */ }),
};
// GOODS_UPDATE_STATUS / GOODS_UPDATE_PRICE / GOODS_UPDATE_STOCK / GOODS_UPDATE_TITLE share PAGE_API_WRITE_ENDPOINT.
```

Service call pattern — `src/services/goods.js`:

```js
import { runEndpoint } from '../adapter/run-endpoint.js';
import { GOODS_LIST } from '../adapter/endpoints/goods.js';

export async function listGoods(page, params = {}, ctx = {}) {
  const result = await runEndpoint(page, GOODS_LIST, params, ctx);
  const goods = Array.isArray(result?.goods) ? result.goods.map(toGoodsRecord) : [];
  return { total: Number(result?.total) || 0, goods, sessionId: result?.sessionId ?? null };
}
```

## 3. Contracts

- Endpoint `spec.name` MUST match the fixture file name `endpoints/<spec.name>.json` written into the sandbox fixture dir (`PDD_TEST_FIXTURE_DIR`)。
- Adapter MUST map platform business errors before raw payload reaches service。
- Business error parser MUST support both camelCase (`errorCode`) and snake_case (`error_code`) conventions。
- `fetch` / `legacy` XHR transport and `page-session` sibling selection have been retired; live transport accepts explicit `page-api` and `yingxiao-api` strategies only and fails closed with `E_USAGE` on unsupported strategies.
- Explicit `page-api` endpoints MUST provide `apiUrl` and `buildPayload`, MUST NOT require `urlPattern`, and MUST NOT silently fall back to XHR collection. Optional `nav.url` prepares the runtime, not a different transport. Optional `method` accepts `'GET' | 'POST'` (case-insensitive, default `'POST'`; other HTTP methods fail with `E_USAGE` / exit 2 before execution). `GET` requests MUST only carry `null`, `undefined`, or an empty plain object payload (`URLSearchParams`, arrays, or non-empty objects fail with `E_USAGE` / exit 2), enforced consistently before the fixture/live transport split and on direct calls to `executePageApiRequest`.
- Explicit `yingxiao-api` endpoints (`promo.entityReport`、`promo.hourlyReport`、`promo.goodsPromotionList`) follow the same `apiUrl`/`buildPayload`/`method` pre-validation contract as `page-api`, declare `nav.url: PDD_HOME` to initialize the `mms` runtime in place (same-origin skip, zero `yingxiao.pinduoduo.com` navigation, zero sibling tabs), exchange `mms /janus/api/subSystem/generateAccessToken` + `yingxiao /mms-gateway/user/getToken` once per `(BrowserContext, mallId)` via singleflight cache (invalidated on HTTP `401`/`403` or `54001`), generate fresh first-party `Anti-Content` from the `mms` page's webpack runtime, and POST directly via `context.request` with `Origin`/`Referer`/`anti-content` headers and `crawlerInfo` body. `promo.hourlyReport` posts to `/mms-gateway/poseidon/api/report/queryRangeReport` with `YYYY-MM-DD` dates (the default day and explicit `Date` inputs use Asia/Shanghai, calendar strings retain their exact day, and a single-day request populates `result.hourlyReportList`; normalizer reads `result.hourlyReportList`).
- `orders.list` and `orders.stats` declare `nav.url: PDD_HOME`. Any page-api endpoint that may run on a freshly opened page (diagnose / segment open sibling pages via `page.context().newPage()`) MUST declare `nav.url`; without it the blank page has no merchant webpack runtime and fails with "page API client unavailable" (the ORDER_STATS bug that made the diagnose orders dimension always partial). Page-api initialization MUST navigate the supplied page only when its current URL is invalid or has a different origin; same-origin pagination MUST NOT reload.
- `orders.list` filter parameters come only from `ORDER_LIST_SCOPES` (`src/adapter/endpoints/orders.js`); callers pass `params.scope` (plus optional positive-integer string `params.goodsId`), never raw `orderType` / `afterSaleType`. Live-verified semantics (`order-list-filters-2026-10-08.md`, `after-sales-refund-reason-recon-2026-11-22.md` §1.1, `yingxiao-direct-and-order-filter-recon-2026-12-09.md` §1): `orderType` 0=全部 1=待发货 2=已发货待收货 3=已收货; `afterSaleType` 0/-1=不过滤 1=仅无售后 2=售后处理中 4=退款成功. Scopes: `all` 0/0 (default), `valid` 0/1 (internal sales scope), `pending_ship` 1/1, `shipped` 2/1, `received` 3/1, `after_sales` 0/2, `refunded` 0/4. Unknown scope or non-positive-integer `goodsId` → `E_USAGE`. Only add a scope after a live sample whose counts match an independent source (e.g. `statisticWithType` or status-5 verification). `pageSize=100` is rejected upstream (`单页数据量过大或非法`, E_BUSINESS); 50 works; values in between are unverified.
- `goods.list` (`POST /vodka/v2/mms/query/display/mall/goodsList`, `page-api` on `PDD_HOME`) supports optional server-side filters `goodsIds` → `goods_id_list` (string array) and `keyword` → `goods_name` (live-verified in `phase2-filter-insurance-sale-quality-recon-2026-12-09.md` §2). `goods.update.status` (`POST /vodka/v2/mms/pc/onSale` for `onsale`, `POST /vodka/v2/mms/pc/offSale` for `offline`, body `{ goodsId }`, invalid status fails closed with `E_USAGE`), `goods.update.price` (`/guide-api/mms/sync/edit/price`), `goods.update.stock` (`/guide-api/mms/sync/edit/quantity`), and `goods.update.title` (`/guide-api/mms/goodsName/batch_edit`) all run via `page-api` from `PDD_HOME` with `WRITE_SUCCESS_RULE` and `mapWriteBusinessError` (omitting `readOnly`).
- `goods.update.price` payload (`buildPayload({ goods_id, market_price?, sku_info_list })`) emits `{ goods_list: [{ goods_id, market_price?, sku_info_list: [{ sku_id: string, price, multi_price }] }] }`, where `price` is single-buy fen, `multi_price` is group-buy fen, `sku_id` matches `/^[1-9]\d*$/` (safe positive integer converted to string), and `market_price` (fen) is omitted when `null`/`undefined`; empty/non-array `sku_info_list`, invalid `sku_id`, or non-positive/unsafe integer prices fail with `E_USAGE`.
- `goods.update.price` uses dedicated module-private `normalizePriceWriteResult(raw)` (leaving `normalizeBatchWriteResult` untouched for `goods.update.stock`, which reads both top-level and `result.fail_goods_num` and maps bare `{ success: true }` to `fail_goods_num: 0`). It reads `raw.result` when it is a plain object carrying any of `success_goods_num` / `fail_goods_num` / `fail_goods_list`, else `raw`; requires strict non-negative safe-integer `success_goods_num` and `fail_goods_num` summing to `1` and optional `fail_goods_list` array with `length <= fail_goods_num` (bare `{ success: true }`, missing/string/negative/contradictory counts, or malformed entries throw `responseShapeError('goods.update.price', ...)` → `E_NETWORK` exit 5). Each `fail_goods_list[]` entry projects strictly to `{ goods_id: string|null, fail_comment: string }` (dropping numeric money fields and `sku_info_list`); `fail_comment` is cleaned by exported `sanitizeFailComment()` (strip control chars, collapse whitespace, trim, redact sensitive `key[:=]val`/`Bearer`/`http(s)://`/11-digit CN mobile via `redactValue`, cap at 200 chars with `…`). Returns `{ success: isSuccessfulResponse(raw, WRITE_SUCCESS_RULE) && failGoodsNum === 0, success_goods_num, fail_goods_num, fail_goods_list, raw }`.
- `experiencePlan.orderInsuranceList` (`POST /mms-gateway/rfreight/postpaid/order_insurance_list`) accepts optional `orderSnList` (live-verified batch size up to 100) while always retaining `createBeginTime` / `createEndTime` (≤ 30 days span; omitting time bounds is rejected with `errorCode: 1`).
- `saleQuality.readyDate` / `detail` / `list` / `topGoods` (`POST /sydney/api/saleQuality/*`) run via `page-api` directly from `PDD_HOME` with `errorMap: 'upstream'`, PUA font-obfuscation rejection on numeric fields and `goodsId`, strict field allowlists (excluding `hdThumbUrl` and unverified flags/enums), and calendar date validation (`phase2-filter-insurance-sale-quality-recon-2026-12-09.md` §3).
- All `mms` `page-api` endpoints across `experience`, `customer-service`, `reviews`, `traffic`, `goods-price`, `experience-plan`, `orders` (including `orders.regionDistribution`), `goods`, `after-sales`, `logistics`, and `sale-quality` declare `nav.url: PDD_HOME` (13/13 representative cross-module endpoints live-verified plaintext from `PDD_HOME` in `phase2-filter-insurance-sale-quality-recon-2026-12-09.md` §4), avoiding heavy sub-page cold-start bundles.
- Read-only endpoint specs explicitly declare `readOnly: true` (fail-closed: mutating endpoints such as `goods.update.*` and `goods.publish.{create_draft,edit_draft,save_decoration,submit}` omit it) so `MerchantSession` (`src/services/session-read-cache.js`) safely coalesces concurrent identical reads via singleflight and reuses cloned results within the same session while invalidating on any write or mall switch.
- `goods.draft.list` (`POST /glide/v2/mms/query/commit/list`, body `{ check_status: 0, start, length, goods_id? }`, `result: { total, list }`) and `goods.draft.delete` (`POST /glide/v2/mms/edit/commit/delete`, requiring both `{ goods_commit_id, goods_id }` to avoid HTTP 500) live in `src/adapter/endpoints/goods-draft.js` as `page-api` on `PDD_HOME` with `readOnly: false` so `session-read-cache` never serves stale drafts; `goods.draft.list` strips media URLs during normalization.
- Page-api initialization MUST check cancellation/deadline before navigation, clamp navigation to `navTimeout` (default `TIMEOUTS.QUICK_NAV`) and the remaining command budget, and recalculate the request budget after navigation. Endpoints without `nav.url` retain direct execution.
- Page request clients MAY resolve to an unwrapped result or a complete business envelope. The adapter MUST produce exactly one envelope layer before endpoint normalization。
- The synthesized envelope is `{ success: true, errorCode: 0, result }`, so the success code a page-api endpoint sees is `0`, not the code captured in the browser (`1000`, `1000000` …). Every page-api `successRule` MUST accept `success: true, errorCode: 0`; prefer the default rule over explicit `codes`, and when listing `codes` include `0`. Guarded by `test/adapter/page-api-success-guard.test.js` (missed twice: #1 traffic, `experiencePlan.*`)。
- Endpoint normalizers MUST reject missing required result fields. A missing field MUST NOT be converted to business zero with `?? 0` or `?? []`。
- `after_sales.list` 与 `after_sales.params` 从 `PDD_HOME` 通过 page-api POST 调用 `/mercury/mms/afterSales/queryList` 与 `/mercury/mms/afterSales/queryParams`。列表请求为 `{ pageNumber, pageSize, orderByCreatedAtDesc: true, startCreatedTime?, endCreatedTime?, searchText?, afterSalesStatusList?, afterSalesType? }`。时间为 Unix 秒，全历史同时省略两个边界；`searchText` 是单号或商品 ID 字符串，状态列表为非空数组。`afterSalesType` 为标量整数（退款 `1`、退货退款 `2`、换货 `3`、补寄 `4`、维修 `5`）；`all` 省略相应筛选字段。线上已验证类型数组会被拒绝，`afterSalesTypeList` 会被忽略。
- `after_sales.list` 响应要求非负整数 `result.total` 与数组 `result.list`。`after_sales.params` 请求为 `{}`，响应要求普通对象 `result.reasonCodeParams` 且每个大类的值为数组，再提取原因码到大类的映射。形状异常统一返回 `E_NETWORK`。
- Normalizers are called as `spec.normalize(raw, params)` with the request params in both transports; they MAY use params to scope validation. `goodsPrice.list` / `goodsPrice.expand` strictly validate only the requested `scenes.single` / `scenes.multi` (quantity `number` only for multi) and keep other scenes as bare `{ consult_price_scene }`。
- `responseShapeError(endpoint, expected)` from `src/infra/errors.js` returns `E_NETWORK` (exit 5); expected-field descriptions MUST NOT include raw payloads. Goods list requires `result.total`, `goods_list` array and valid quantity on each item; nonnegative finite numeric strings remain accepted.
- Promo entity/hourly reports require their collection, aggregate metrics and per-row metrics (`impression`, `click`, `gmv`, `spend`/`cost`). Supported top-level/reportInfo and MoneyVO aliases remain valid. Explicit zeros and empty collections are valid only with required aggregates present; optional enrichment remains optional.
- Page runtime discovery MUST be bounded. Runtime/client absence maps to a diagnosable `PddCliError`; it is not evidence that the business result is zero。
- Rate limit behavior: 3 consecutive HTTP 429 triggers global cooldown; retry delays are `[1000, 2000, 4000]` ms。
- Business code `40002` means high-frequency or risk-control rejection with ambiguous cause, remains `E_BUSINESS`, and MUST NOT trigger rate-limit cooldown by itself。
- Raw payload debug MAY go to stderr only through `PDD_DEBUG_RAW=1` redacted JSONL; stdout envelope is unaffected。
- Explicit `page-api` endpoints MAY supply `apiUrl` as `(params, ctx) => string` (resolved & validated in `send()` before the fixture/live split and in `_attemptPageApi`); `resolveEndpointStrategy()` treats functional `apiUrl` on `page-api` specs as non-ambiguous. `send()` runs `spec.buildPayload(params, ctx)` and `validatePageApiPayload()` for both `GET` and `POST` `page-api` specs in both fixture and live modes.
- `logistics.forwardTrack`（`page-api` POST `/artascope/express/track/query`，参数 `{ orderSn, source: 'mms_order_detail', filterInvalidDefaultTrace: true }`，`fixtureVariantKey: 'orderSn'`）与 `logistics.reverseTrack`（`page-api` GET `/express_base/mms/track/sale_back?shippingId=&trackingNumber=`，`fixtureVariantKey: 'trackingNumber'`）在 adapter 层通过白名单剔除 `shippingPhone`、`postman_name`、`postman_contact` 等 PII 字段。缺少 `result` 键抛 `responseShapeError`，显式 `result: null` 归一化为 `available: false`。
- 物流失败响应的 `redactRaw` 与 `errorMapper` 仅保留布尔 `success`、结果存在标记和按各自端点轨迹键（正向 `traceList`、逆向 `traces` / `trace_list` / `traceList`）统计的轨迹条数，剔除 `error_code`/`errorCode`、`error_msg`/`errorMsg` 与原始轨迹正文并输出固定中文错误文案。HTTP 4xx/5xx 先处理通用认证及限流状态；其余响应仅在含非成功业务错误码时映射为 `E_BUSINESS`，无业务错误码或仅含成功码时保持 `E_NETWORK`（含 `page-api` 合成的 `{ success: false, errorCode: null, errorMsg }`）。`page-api` 传输层拒绝向 `detail.reason` 写入固定枚举 `'page_api_transport_error'`。

## 4. Validation & Error Matrix

| 条件                                  | 行为                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------ |
| unsupported live endpoint strategy    | `E_USAGE` (exit 2); fail closed with no XHR fallback                     |
| page-api blank/wrong-origin page with nav.url | navigate in place before discovery; navigation failure maps to E_NETWORK |
| page-api endpoint without nav.url on a blank page | runtime/client absent → mapped network error; fix by declaring `nav.url`, never by XHR fallback |
| page-api command budget exhausted or signal aborted | E_TIMEOUT; do not start page API execution                       |
| page runtime/client not ready in bounded wait | mapped network `PddCliError`; no legacy fallback                  |
| page-api complete envelope returned   | preserve the envelope; never create `result.result`                      |
| page-api unwrapped result returned    | wrap exactly once before endpoint normalization                          |
| required order/goods/promo result field missing or invalid | fail response-shape validation; never emit fabricated zero |
| platform business error field present | mapped business/rate-limit/auth error with exit code 3/4/6 as applicable |
| HTTP 429 retryable                    | retry using configured delays; after threshold enter cooldown            |
| endpoint spec name changed            | update fixture file and tests in same change                             |
| raw payload contains sensitive fields | redact before logs/debug output                                          |

## 5. Good/Base/Bad Cases

- Good：new endpoint adds spec, fixture payload, adapter test, and service normalizer in one change。
- Base：service receives platform payload only long enough to normalize it into stable `data` shape。
- Bad：command handler filters `xhr.response.data.list` directly; this duplicates adapter/service contracts。

## 6. Tests Required

- Unit tests for `readBusinessError()` covering camelCase and snake_case。
- Fixture e2e for every new or renamed endpoint `spec.name`。
- Rate-limit tests for retry delays/cooldown without real sleeps where possible。
- Fail-closed test in `test/adapter/endpoint-client.test.js` asserting unsupported non-direct live strategies return `E_USAGE` without XHR fallback.
- Page-api tests for Webpack 4/5 runtime capture, delayed readiness, bounded failure, envelope shape normalization, and no XHR fallback.
- Page-api initialization tests MUST cover blank/wrong-origin preparation, same-origin pagination without reload, no-nav direct execution, navigation failure and deadline/cancellation checks; preparation time MUST reduce the subsequent request budget.
- Order endpoint tests MUST distinguish a legitimate typed zero from absent fields。
- `orders-contract.test.js` MUST assert the default payload is `orderType: 0, afterSaleType: 0`, every `ORDER_LIST_SCOPES` mapping, unknown scope → `E_USAGE`, and that a stray `params.orderType` is ignored。
- `test/adapter/goods-contract.test.js`, `test/adapter/promo-hourly-contract.test.js`, and `test/adapter/promo-money.test.js` MUST distinguish absent/invalid required metrics from explicit zeros, empty collections and supported numeric aliases.

## 7. Wrong vs Correct

### Wrong

```js
const payload = await page.waitForResponse('/api/foo');
return JSON.parse(await payload.text());
```

### Correct

```js
const payload = await runEndpoint(ctx, fooEndpointSpec, params);
return normalizeFoo(payload);
```
