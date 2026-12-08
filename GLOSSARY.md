# pdd-cli Domain Language

This glossary defines project-specific terms used when discussing merchant operations, authentication, and source-product publishing.

## Merchant Authentication

**Merchant Session Validity**:
The server-side condition in which Pinduoduo accepts saved merchant credentials for a safe authenticated merchant request. Local Cookie expiry, auth-state presence, daemon liveness, homepage HTTP 200, and customer-service IM connectivity do not establish it.
_Avoid_: Cookie alive, daemon online, login file valid, IM online

**Merchant Authentication Check**:
A safe request whose endpoint-specific result explicitly reports whether saved merchant credentials are currently accepted. A successful check establishes Merchant Session Validity at that moment, but does not prove that the session was extended.
_Avoid_: Heartbeat, refresh, keepalive

**Merchant Session Renewal**:
A server-side extension or replacement of the time window in which merchant credentials remain accepted. It requires direct credential/response evidence or a controlled time-series comparison; a successful Authentication Check, local auth-state write, or auxiliary Cookie update does not establish renewal.
_Avoid_: Check succeeded, snapshot refreshed, Cookie touched

**Merchant LoginToken Consumption**:
The use of a source-identified merchant LoginToken to establish verified, account-bound Cookie materials for subsequent merchant operations. It does not imply issuance of a new server-side credential or Merchant Session Renewal.
_Avoid_: Token exchange, silent renewal, Cookie refresh

**Merchant Cookie Repair**:
The restoration of an account's missing or inconsistent browser Cookies from retained, verified merchant credentials belonging to that account. It does not issue a new LoginToken or establish Merchant Session Renewal.
_Avoid_: Session renewal, Token exchange, service-side Cookie refresh

**Authoritative Auth Verification**:
A live verification whose verdict reflects direct upstream evidence and may be recorded on the account's stored authentication state. Cached rejection hits and simulated fixture checks are non-authoritative and leave persisted check history unchanged.
_Avoid_: Cached check, simulated check, blind overwrite

**Human-Mediated Recovery**:
Interactive re-authentication in the explicit console (QR scan, SMS verification, or captcha takeover) triggered when automatic password relogin cannot proceed. Manual QR recovery preserves an existing wrong-password circuit breaker, whereas a verified password-assisted recovery clears it along with open human-action items.
_Avoid_: Auto-relogin, silent recovery, implicit console login

**Preflight Merchant Auth Check** (前置商家认证预检):
A pre-execution check of saved merchant credentials that gates whether an authenticated command may proceed and establishes the active shop identity. It never authorizes persisting or overwriting stored credentials, which still require verification of a browser-selected snapshot.
_Avoid_: Persistence verification, credential commit check, full re-verification

**Auth-Scoped Cookie Change** (认证作用域 Cookie 变更):
A material difference—such as added, removed, rotated, or meaningfully extended cookies—within the subset of cookies scoped to Pinduoduo's fixed merchant authentication endpoints during a command run. Unrelated site analytics cookies and browser storage writes fall outside it and do not trigger re-verification or credential persistence.
_Avoid_: Any storage change, full storageState diff, localStorage churn

## Goods Publishing

**Source Product Fetch**:
The consumer-side retrieval of product information used as input for publishing a merchant product. It is separate from all merchant-side draft, form-fill, save, and submit operations.
_Avoid_: Whole publish flow, merchant scraping

**Source Fetch Proxy**:
A proxy used only during Source Product Fetch. It must not carry merchant-side traffic or other CLI commands.
_Avoid_: Global proxy, publish proxy

**Proxy-Required Fetch**:
A Source Product Fetch for which proxy use was explicitly enabled. If proxy acquisition or connection fails, the fetch fails rather than falling back to the machine's direct network.
_Avoid_: Proxy-preferred fetch, automatic direct fallback

**Retryable Source Proxy Fault**:
A proxy infrastructure outage or network connection failure during Proxy-Required Fetch that permits bounded fresh-proxy retries before failing closed. Empty-Shell Responses, Consumer Account Degradation, proxy authentication failures, quota or rate-limit errors, and hard challenges stop immediately without proxy rotation.
_Avoid_: Retryable Source Degradation, unlimited rotation, empty-shell/degradation proxy retry

**Empty-Shell Response**:
A source-product page response that loads without product payload behind an IP or application wall. Unlike Consumer Account Degradation, it signals IP or page throttling rather than account impairment, so it preserves saved consumer login state and records scrape cooldown.
_Avoid_: Consumer Account Degradation, missing price, dead consumer account

**Proxy Attempt Context**:
A fresh consumer-side browser context created for one Source Fetch Proxy attempt. It reads the shared consumer login snapshot but never writes proxy-session state back to that snapshot.
_Avoid_: Reused proxy context, mutable shared consumer session

**Source Proxy Lease**:
A normalized, time-limited proxy allocation used by exactly one Proxy Attempt Context. Qingguo-specific API fields and errors are translated before the lease reaches the source-fetch flow.
_Avoid_: Raw Qingguo response, reusable global proxy

**Consumer Account Degradation**:
A consumer account state in which the saved login remains accepted, but a source-product page withholds price or SKU information. The first observed degradation signal stops the fetch and permanently invalidates the saved consumer login snapshot; recovery requires logging in with another consumer account.
_Avoid_: Dead account, expired login, proxy failure

**Login Online Check**:
A lightweight doctor check that verifies whether the merchant or consumer login state is still accepted. It does not certify proxy connectivity, source-product rendering, price visibility, SKU visibility, or source-fetch readiness.
_Avoid_: Source fetch health check, risk-control diagnosis

## Browser Runtime

**Headless Consistency Profile**:
The fixed browser launch and Context used by automated headless commands: true `headless:true` with only `--enable-gpu`, a host-platform Chrome UA derived from the running browser version, viewport `1902x984`, screen `1920x1080`, DPR `1`, `zh-CN`, `Asia/Shanghai`, and only the three approved window/screen getter overrides. Chrome still owns renderer selection. It reduces project-created contradictions but is not an undetectability promise.
_Avoid_: Stealth profile, random fingerprint, anti-detect browser

**Desktop Natural Profile**:
The Context used by `--headed`. It uses `viewport:null` and leaves UA, locale, timezone, DPR, screen, and window properties to the visible browser environment.
_Avoid_: Headed consistency spoofing, desktop fingerprint preset

**Runtime Browser Profile**:
Internal metadata bound to one Browser instance, recording headless/headed mode (`Headless Consistency Profile` or `Desktop Natural Profile`), the Patchright `chromium` channel, browser version, and its fixed Context configuration. Every consumer Context or `Proxy Attempt Context` inherits this profile from either the shared merchant Browser (`inherit`) or an isolated consumer Browser session (`isolated-headed` / `isolated-headless`) before adding only its read-only storage snapshot and optional `Source Fetch Proxy`, with no custom Context overrides.
_Avoid_: Global browser config, caller-defined Context overrides

**Property Override Allowlist**:
The complete handwritten browser-property override surface: `window.outerWidth`, `window.outerHeight`, and `screen.availHeight`, implemented by proxying their native getters while preserving descriptors. UA is set through the Context option, not an init-script getter.
_Avoid_: Navigator patch bundle, fingerprint spoof script

**Bundled Chromium Path**:
The unified launch policy that always launches Patchright bundled Chromium (`channel: 'chromium'`) for both headless and headed runs and propagates launch errors directly without cross-channel switching.
_Avoid_: System Chrome probing, silent browser switching

## Operating Reports

**Merchant Cost Entry**:
A per-unit cost supplied by the merchant because Pinduoduo does not hold it: goods purchase cost, packaging cost, courier cost, and optional fixed per-order items. A goods item without a cost entry has unknown profit rather than zero cost.
_Avoid_: Platform cost, default cost, estimated cost

**Goods Net Profit**:
The amount a goods item earned in a reporting window anchored on order confirmation (payment) time: its order revenue, less successful refunds, Merchant Cost Entries multiplied by the corresponding quantities, platform-charged Return-Shipping Insurance Fees, and attributed promotion spend. Profit or loss is expressed only by the sign of the number; no break-even threshold or profit classification is reported.
_Avoid_: Profitable goods, loss-making goods, break-even ROI

**Return-Shipping Insurance Fee** (退货包运费服务费):
The per-order service fee Pinduoduo charges the merchant under the Consumer Experience Plan, reported verbatim from platform fee records and deducted from Goods Net Profit. It is distinct from platform-paid buyer Shipping Compensation (运费补偿) and retired merchant-entered manual insurance.
_Avoid_: Shipping compensation, manual insurance, merchant cost entry

**Platform-Reported Score**:
A score or indicator issued by Pinduoduo itself, such as the 店铺综合体验星级 (Shop Experience Star Rating), the 领航员综合分 industry rank it is based on, and its per-dimension indicators, reported verbatim. It is distinct from scores generated by the CLI, which remain prohibited.
_Avoid_: Health score, CLI score, derived grade

**Negative Review**:
A buyer review whose description score is 3 stars or lower, covering both 中评 (3 stars) and 差评 (1-2 stars). Review keywords come only from Pinduoduo's own review tags; the CLI does not segment review text itself.
_Avoid_: Bad review (unscoped), keyword mining, word frequency

**Substantive Review** (实质内容评价):
A buyer review that carries buyer-authored text (main or append comment beyond pure punctuation, symbols, emoji, digits, or single-character repetition) or a Negative Review rating. It is distinct from Pinduoduo Data Center's platform-defined 有效评价 and uses only deterministic criteria with no subjective phrase lists.
_Avoid_: Valid review, effective review, invalid info, noise review

**Platform Placeholder Review** (平台占位评价):
A review returned in the merchant evaluation list whose main comment is an auto-filled platform praise template rather than buyer-authored text. It is distinct from system default reviews that the platform omits from the evaluation list altogether.
_Avoid_: System default review, empty review, fake review

**Reply-Rate Caliber**:
The upstream source that defines a customer-service reply metric such as the 3-minute manual reply rate. Pinduoduo exposes several calibers that disagree for the same shop and day; every reported value names its caliber, and values from different calibers are never mixed or compared as one series.
_Avoid_: The reply rate, unified reply rate

**Inquiry Conversion** (询单转化):
The share of buyers who consulted customer service on a day and then completed a group purchase, as reported by 多多客服-销售数据: an order placed within 3 days of the consultation counts toward the consultation day, so the figure exists only for days at least 3 days old. A range value is the platform's own range summary, and with zero inquiring buyers the rate is unknown rather than 0.
_Avoid_: Conversion rate (unscoped), payment conversion, CLI-computed conversion

**Customer-Service Sales** (客服销售额):
The transaction amount Pinduoduo attributes to customer-service consultations under the same 3-day attribution as Inquiry Conversion, reported verbatim. It is stated separately from the order revenue used in Goods Net Profit; the two are never added or subtracted.
_Avoid_: Shop sales, order revenue, 客服可提升销售额 (a platform projection, outside the report)

**Obfuscated Metric**:
An upstream numeric value delivered as Private Use Area characters under a per-load remapped font. It counts as a fact only after decoding and a cross-check against a plaintext source; otherwise it is reported as unavailable.
_Avoid_: Encrypted data, garbled number, best-effort decode

**Estimated Merchant Receipt** (预估实收):
The per-unit amount Pinduoduo estimates the merchant receives for a SKU at its current price: the pre-coupon price (券前价) less the discounts funded by the merchant. It is a Platform-Reported figure, reported verbatim; the CLI never recomputes it from prices or fee rates. It is a forward-looking per-unit estimate and is distinct from the order revenue used in Goods Net Profit. Pinduoduo offers it as a single-unit receipt and as the lowest average multi-unit receipt, and under two merchant-discount calibers: 商家出资常规优惠 (regular merchant discounts) and 商家出资所有优惠 (additionally non-public discounts, multi-order instant reductions, and merchant-funded platform coupons). Every reported value names its caliber, and values from different calibers are never mixed.
_Avoid_: Net income, settlement amount, buyer price, CLI-calculated receipt

**Non-Promo Sales**:
The orders and transaction amount of a goods item that remain after subtracting the promotion's direct attribution from the goods total. It is a derived difference rather than a platform-reported split; a negative difference is unknown, not zero. Visitors are never split this way because promotion clicks are not visitors.
_Avoid_: Free traffic, natural traffic, organic visitors

## After-Sales

**After-Sales Case** (售后单):
A single buyer-initiated post-order request—covering refund, return-and-refund, exchange, resend, or repair—tracked by its own application time and lifecycle status. It is distinct from an Order: one Order can have multiple After-Sales Cases over time, and a case can close without a refund.
_Avoid_: Refund (as a blanket term), refunded order, order after-sales status

**After-Sales Reason** (售后原因):
The platform-recorded structured reason attached to an After-Sales Case, expressed as a reason code and label such as 不想要了, 尺码没选对, or 质量问题. It is separate from buyer free-text explanations, negotiation logs, and Data Center quality-refund classifications.
_Avoid_: Refund comment, buyer remark, quality refund

**After-Sales Reason Category** (售后原因大类):
One of Pinduoduo's coarse workbench filter groups (such as 七天无理由退货, 质量问题, 商品描述不符, 发货履约原因, 少件, 疑似假货, or 其他原因) mapped to sets of reason codes. Because the platform leaves some live reason codes ungrouped, an After-Sales Case can carry a known After-Sales Reason with an unknown category.
_Avoid_: Reason bucket, CLI classification, inferred category

## Goods Catalog

**Current Group Price** (当前拼单价):
The active group-purchase price range currently shown for a goods item in the merchant goods list, reflecting any promotional price override in effect.
_Avoid_: Original price, regular price, receipt price

**Daily Group Price** (日常拼单价):
The baseline group-purchase price range configured for a goods item outside temporary promotional overrides; comparing it with Current Group Price indicates whether a promotional price is currently in effect.
_Avoid_: Single-buy price, market price, activity price

**Catalog Sales** (商品列表口径销量):
The cumulative or 30-day sales count reported directly on the merchant goods list by Pinduoduo, distinct from Data Center period orders and locally aggregated order quantities.
_Avoid_: Period orders, net sales, segment units sold

**Merchant Goods Code / Merchant SKU Code** (商家商品编码 / 商家 SKU 编码):
An optional external identifier assigned by the merchant to a goods item or SKU for ERP and warehouse reconciliation, distinct from Pinduoduo's platform-assigned goods and SKU identifiers.
_Avoid_: Platform ID, goods ID, SKU ID

## Command Execution

**Merchant Session** (商家会话):
A bounded, single-account execution lifetime owning one account lease, one verified merchant browser context, and one shared rate-limit state across one or more merchant queries. Every standalone authenticated command is a single-query Merchant Session, whereas `pdd run` executes multiple queries inside one.
_Avoid_: Daemon session, background worker, warm pool

**Execution Plan** (执行计划):
A validated batch of merchant sub-queries submitted to a single Merchant Session via `pdd run`. Eligible read-only queries run concurrently on isolated pages, while mutating, composite multi-page, and cross-shop queries serialize behind exclusive barriers.
_Avoid_: Shell pipeline, batch accounts, background job
