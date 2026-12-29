# ADR 0009: MerchantSession deep module, cold-start slimming, and `pdd run` plan entry

## Status

Accepted — 2026-12-08 (implemented across Tickets 01–05 on `feat/merchant-session-run`: browser-free preflight `AuthPort.checkMerchant({ scope: 'shop_read' })`, `Auth-Scoped Cookie Change` dirty-check, readonly lease wait budget, `MerchantSession` deep module, `pdd run` execution plan with bounded concurrency & serial barriers, specs/agent docs sync, and full `npm run check` (`knip` + Vitest) verification)

## Context

Each live `needsAuth` command currently runs a strictly serial startup and teardown chain in `src/commands/runner/single-lifecycle.js`:

1. Cold-launch Patchright Chromium and initialize the main `BrowserContext`.
2. Snapshot `storageState`, spin up a second `BrowserContext` (`createSnapshotContext`), and send three serial HTTPS probes (`checkLogin` → `querySimpleCredential` → `queryMallAuditInfo`).
3. Navigate unconditionally to `PDD_HOME` and run `detectLiveMallContext` right after `domcontentloaded`. When SPA state has not populated yet, the probe falls through to `mall-xhr-probe.js` (3 s wait) and `mall-reader.js` `tryOpenSwitcher` (8 selectors × 1.5 s = up to 12 s), producing 5–22 s single-command latency (~80–120 s across 10 serial commands).
4. After `spec.run(ctx)` finishes, create a third `BrowserContext` and repeat all three serial HTTPS probes before committing encrypted `storageState` to SQLite, even when no authentication cookies changed.

Additionally:

- `withMerchantAuthUpdate` hardcodes a `15000 ms` lease wait cap (`budgetMs(options, 15000)`), ignoring caller-provided non-zero `timeoutMs`. Because mainstream Agents (Hermes, OpenClaw, Claude Code, Codex, Gemini CLI) emit parallel tool calls in one turn, concurrent same-account CLI calls contend on the exclusive account lease and fail with `E_LOCK_TIMEOUT` whenever an in-flight command exceeds 15 s.
- `querySimpleCredential` already returns the authoritative `{ mallId, displayName }` during pre-command verification; every business view except `shops.list` only consumes `mallCtx.activeId`, and `shops.list` already falls back to `listMalls(ctx.page)`.
- Every endpoint spec except `ORDER_DETAIL` already declares its own `nav.url` and navigates lazily on demand (`attemptPageApi` uses `skipIfSameOrigin: true`).
- Source-level verification of Agent runtimes (Hermes, OpenClaw, Codex CLI, Gemini CLI, Claude Code) established that:
  - A single-process multi-query shell command (`pdd run`) works across **6/6 Agents** with zero resident infrastructure.
  - An interactive stdin/stdout `pdd session` fails on **3/6 Agents** (Gemini CLI and Claude Code lack background stdin write tools; Hermes and OpenClaw require PTY mode, which echoes/mangles single-line JSON and carries `pywinpty` caveats on Windows).
  - A stdio MCP server (`pdd mcp`) works across **6/6 Agents** and lets the Agent host own process lifecycle, making it the preferred Stage-2 host if dependent multi-turn serial queries later require warm reuse.

## Decision

- **Keep `pdd daemon` out of ordinary command execution**:
  - Preserve [ADR 0003](0003-reintroduce-explicit-daemon-console.md): ordinary commands remain standalone processes with zero communication to `pdd daemon`.
- **Encapsulate the session lifecycle in a `MerchantSession` deep module (`open` / `run` / `close`)**:
  - Consolidate account lease management, deterministic pre-launch fast-fail, concurrent preflight verification and Chromium launch, authoritative `mallCtx` construction, lazy `PDD_HOME` navigation, shared `EndpointClient` execution, and post-session dirty-check persistence behind one cohesive interface used by both single commands and `pdd run`.
  - **Deterministic fast-fail before Chromium launch**: inspect `tx.state` before launching Chromium for `bound_mall_id` mismatch or known-rejected / missing-`PASS_ID` states where `decideRelogin(..., { decrypt: false })` resolves to `fail` (missing password, breaker open, awaiting human, throttled), exiting with zero browser launches and zero HTTPS requests while preserving exact error codes and details. When `decideRelogin` resolves to `attempt`, launch Chromium once directly with device state for password relogin.
  - **Browser-free Preflight Merchant Auth Check overlapped with Chromium launch**: preserve the frozen 3-method `AuthPort` contract (`checkConsumerOnline`, `checkMerchant`, `verifyAndSeal`) by extending `checkMerchant(state, { scope: 'shop_read', expectedMallId })` (default `scope: 'login'` unchanged for patrol). Under `scope: 'shop_read'`, live `AuthPort` performs in-memory RFC 6265 cookie selection across the three fixed verification URLs (`checkLogin`, `querySimpleCredential`, `queryMallAuditInfo`), verifies cross-target `PASS_ID` consistency, executes `checkLogin` followed by parallel `querySimpleCredential` and `queryMallAuditInfo`, and returns `{ verdict, identity, ... }` without sealing a candidate. Run preflight concurrently with `browser.openSession()` using structured rejection guards and guaranteed browser teardown on preflight failure or timeout.
  - **Keep `pdd doctor` and persistence verification strict**: `pdd doctor` retains its single real-browser verification boundary (benefiting from parallel `querySimpleCredential` and `queryMallAuditInfo` inside `probeMerchantShop`). Every credential commit (after relogin or post-session cookie change) continues to require browser-selected frozen snapshot verification (`verifyAndSeal`) and revision-CAS commits.
  - **Authoritative `mallCtx` and lazy `PDD_HOME` navigation**: when `--mall` is omitted (except `shops.list`), build `mallCtx` directly from authoritative `{ mallId, displayName }` returned by `querySimpleCredential` (`source: 'verified_shop_endpoint'`), skipping `detectLiveMallContext`. Keep `mall-reader`'s 6-layer probe chain unchanged for cross-shop `--mall` switching, `shops.list`, and non-auth flows. Short-circuit `--mall` when the validated ID equals `verifiedMallId`. Add `nav: { url: PDD_HOME }` to `ORDER_DETAIL`, and restrict upfront `page.goto(PDD_HOME)` strictly to `shops.list` and cross-shop `--mall` switching.
  - **Auth-Scoped Cookie Change dirty-check writeback**: on `MerchantSession.close()` after at least one succeeded operation (and no cross-shop switch), compare cookies matching any of the three fixed verification URLs at the same timestamp between the latest committed `tx.state` baseline (which advances after relogin) and `context.storageState()`, keyed by `(domain.toLowerCase(), path, name)` preserving leading dots. Mark dirty on any unbound legacy state (`!boundMerchantMallId(tx.state)`), added/removed cookie, value or `partitionKey` change, session↔persistent toggle, or `expires` shift ≥ 3600 s (1 hour). Skip post-session `createSnapshotContext`, three HTTPS probes, and SQLite writes when clean; run fail-closed `verifyAndSeal` + CAS commit when dirty.
- **Add single-process multi-query plan entry (`pdd run`) sharing one `MerchantSession`**:
  - Support both shorthand (`pdd run orders.list goods.list --json`) and structured JSON plans (`pdd run --plan <file|-> [--concurrency <1..4>] --json`), reusing the existing Commander command tree via a fresh `Command` instance per sub-query so every argParser, `.choices()`, `.conflicts()`, and `preAction` hook executes with zero duplicated validation logic.
  - Validate the entire plan, options, exclusions (`run`, `goods.publish`, `local`, `maintenance`, `--headed`, and `--all-accounts` combined with `allowAllAccounts: false` writes) before account resolution or browser launch (`E_USAGE`, exit 2, `xhr_count: 0`).
  - Run eligible read-only queries concurrently (default concurrency `2`, configurable `1..4`) on isolated tabs with per-query `pageSession` and shared `EndpointClient`; run composite multi-tab reads (`diagnose.shop`, `goods.segment`), `shops.list`, writes (`goods.update.*`), and cross-shop `--mall` switches behind exclusive serial barriers (restoring `verifiedMallId` for subsequent default-mall queries, and inspecting `meta.exit_code` for non-throwing `goods.update.batch`).
  - Emit a v2-compliant `results[]` array envelope (strict `snake_case`, fixed per-item fields, `summary`, Chinese `headline[]`, `ExitCodes.PARTIAL = 7` on partial failure, highest-severity exit code on all-failed) aligned with `buildBatchEnvelope` so `pdd run --all-accounts` preserves partial query data and propagates exit code `7`.
- **Mitigate concurrent Agent lease timeouts immediately**:
  - Honor explicit non-zero `options.timeoutMs` in `withMerchantAuthUpdate` (preserving default 15 s for direct/write callers and `timeoutMs === 0` try-once for patrol) so readonly commands bound lease wait by remaining `--timeout` budget (up to a higher readonly cap).
  - Document same-account concurrency guidance and `pdd run` usage in `skills/pdd-cli/SKILL.md` and `skills/pdd-cli/operations.md`.

## Considered Options

- **Extending `pdd daemon` into an optional warm browser pool and concurrent RPC host**: Rejected. It requires an authenticated local RPC surface isolated from the LAN-capable console port, wave-scoped leases with `revision` revalidation, singleflight recovery, and pre-/post-acceptance fallback semantics. Single-command slimming + single-process `pdd run` delivers ~2.5–4.5 s single commands and ~5–8 s for 10 known queries with zero resident infrastructure.
- **Interactive stdin/stdout `pdd session`**: Rejected. Incompatible with Gemini CLI and Claude Code (no background stdin write) and fragile on Hermes/OpenClaw (PTY echo/newline mangling and Windows `pywinpty` constraints).
- **Stage-2 stdio MCP server (`pdd mcp`)**: Deferred, not rejected. Supported by 6/6 Agents and cleaner than daemon RPC because the Agent host manages lifecycle; if real workloads later show heavy dependent serial chains ("see A, then decide B"), `pdd mcp` can layer directly onto `MerchantSession` under a separate ADR.
- **Relaxing SQLite account leases for OS-level multi-process read concurrency**: Rejected because N concurrent CLI processes launch N Chromium instances, bypass the shared `EndpointClient` rate limiter (`2 QPS`, `burst: 3`), and risk competing cookie writebacks.
- **Patching `single-lifecycle.js` inline without extracting `MerchantSession`**: Rejected because lease, preflight, browser, mall, and dirty-check persistence belong together behind one deep interface with a single test seam.
- **Direct JSON-to-`ctx.config` bypass in `pdd run --plan`**: Rejected because option parsers, `.conflicts()`, `.choices()`, and `preAction` hooks live on Commander definitions; reusing fresh Commander instances over argv arrays prevents validation drift.
- **Comparing full `storageState` (`cookies` + `origins`) for dirty-check persistence**: Rejected because routine site telemetry cookies and `localStorage` timestamps cause frequent false positives.

## Consequences

- Single-command cold-start overhead is reduced from 5–22 s to ~2.5–4.5 s (removing upfront `createSnapshotContext`, blind `mall-reader` XHR/DOM probing when `--mall` is omitted, upfront `PDD_HOME` navigation for non-home endpoints, and clean-session post-command persistence); 10 known queries via `pdd run` share a single `MerchantSession` (~5–8 s expected) while preserving single-process isolation and ADR 0003 boundaries (real-account timing confirmation remains gated on explicit user authorization).
- Existing tests asserting post-command writeback without cookie mutation, `detectCurrentMall` without `--mall`, or serial 1-request `probeMerchantShop` failure have been updated alongside new coverage for deterministic fast-fail, parallel preflight cleanup, dirty-check skip/commit, readonly lease budgets, `MerchantSession` lifecycle, and `pdd run` concurrency/barriers/E2E (`npm run check` green).
- `docs/architecture-overview.md` and `skills/pdd-cli/{SKILL.md,operations.md}` are synced with the implemented contracts.
