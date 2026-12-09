# Runtime Lifecycle Contract

## 1. Scope / Trigger

适用于修改 `bin/pdd.js`、command registry（`src/commands/registry/index.js`）、`withCommand()`、runner internals、`MerchantSession`（`src/services/merchant-session.js`、`src/services/merchant-session-runtime.js`）、`pdd run`（`src/commands/run.js`、`src/commands/run-plan.js`）、fixture runtime、batch executor、signal/fatal handler、envelope finalization 的工作。

## 2. Signatures

一次 CLI 调用的标准链路：

```text
node bin/pdd.js <domain> <command> [flags]
  -> registry/index.js registerCommands(program, wireAction)   统一注册全部域命令与 pdd run（先于解析）
  -> program.parseAsync()                                      解析全局与命令选项
       option parser 抛 InvalidArgumentError -> exitOverride -> E_USAGE envelope（exit 2，不进入 runner）
  -> wireAction(cmd, name, runFn, { runtimeConfigPolicy })     合并选项（mergeCommandOptions）、加载运行配置与 logger、注入 shutdown signal
  -> withCommand(spec) -> 可选 pre-auth prepareOpts（如 pdd run 在账号/浏览器前用独立 Commander 校验计划）
       -> executeSingle | executeBatch（allAccounts && needsAuth）
       executeSingle: resolveAccount -> armDeadline ->
         needsBrowser:false && !needsAuth   -> executeWithoutBrowser
         spec.runSession（如 pdd run）      -> MerchantSession.open(runtime, { readOnly, headed }) -> spec.runSession -> session.close({ persist })（Live 与 Fixture 统一走 MerchantSession）
         runtime.mode === 'fixture'         -> executeFixture
         live + needsAuth:false             -> executeUnauthenticatedLive（withSession -> resolveUnauthenticatedMall -> pageSession -> spec.run）
         live + needsAuth:true（默认单命令）-> MerchantSession.open(runtime, { readOnly, headed }):
             1) withMerchantAuthUpdate 账号租约（只读上限 60s 随 --timeout 裁剪，写 15s）
             2) 确定性前置快失败：bound_mall_id 冲突 / known_rejected / Live 缺 PASS_ID 经 decideRelogin({ decrypt: false })：fail 则 0 次启动 Chromium；attempt 则以设备态单次启动重登
             3) 并行发起 browser.openSession 与无浏览器前置预检 AuthPort.checkMerchant({ scope: 'shop_read' })（含 tagOutcome 吸收拒绝与失败/超时结构化清理）
             4) 构造权威 defaultMallCtx（source: 'verified_shop_endpoint'）；延迟 PDD_HOME 导航（仅 shops.list 与跨店 --mall 导航；同店 --mall 短路）
             5) session.run(spec, opts)（单命令复用主标签页）或 session.runPlan(plan)（pdd run：调度属性由各命令 withCommand spec 自声明；全部只读零跳转命令含 diagnose.shop / goods.segment / promo.roi / goods.profit / goods.traffic 按 1..4 默认 3 有界并发并共享主标签页 + 同源导航单飞合并 + 会话级只读 singleflight 去重缓存，每条查询独立 pageSession + 共享 EndpointClient；声明 runExclusive: true 的 shops.list、写命令 goods.update.*、跨店 --mall 及切回默认店走独占串行屏障并清空读缓存）
             6) session.close({ persist }): 关闭主标签页 -> hasAuthScopedCookieChange 脏检 -> 仅脏且未跨店切换时 browser snapshot verifyAndSeal + CAS 写库 -> 关浏览器 -> 释放租约
  -> service 编排领域流程；adapter 经 endpoint client 传输（fixture 模式替换 send）
  -> runner/envelope-finalizer.js finalizeSuccess / finalizeError -> emitOnce（infra/output.js）
  -> process exits with ExitCodes 0-7；信号 130/143
```

Real example — `src/commands/orders/list.js`:

```js
import { withCommand } from '../_runner.js';
import { getOrderListView } from '../../services/orders.js';

export const run = withCommand({
  name: 'orders.list',
  needsAuth: true,
  needsMall: 'switch',
  async run(ctx) {
    const { page: pageNumber = 1, size = 20, since, until, status } = ctx.config;
    const scope = resolveStatusScope(status);
    // service 读取 ctx.mallCtx 并返回 v2 data：{ headline, items, total, mall_id }
    return getOrderListView(ctx.page, { page: pageNumber, size, since, until, scope }, ctx);
  },
});
```

## 3. Contracts

- Every command handler（含 `init`、`login`、`login.consumer`、`doctor`、`account.*`、`config.*`）MUST wrap with `withCommand()`，经统一 `envelope-kernel` 与 finalizer 精确输出一个 envelope。
- `--json` mode MUST write exactly one JSON envelope line to stdout。
- Human diagnostics MAY go to stderr/logger, never pollute JSON stdout。
- Signal/fatal errors MUST map to a valid `PddCliError` / `ExitCodes` envelope where possible。
- Fixture mode MUST bypass real browser/platform calls while preserving command envelope semantics。
- `executeSingle` MUST await live execution inside its timer-owning `try/finally`; returning an unawaited promise clears the deadline too early. Clear timers and composed-signal listeners only after execution settles.
- `MerchantSession` (`src/services/merchant-session.js` + `src/services/merchant-session-runtime.js`) is the single deep module owning one merchant account lease, deterministic pre-launch fast-fail, parallel preflight + Chromium launch with rejection-absorbing teardown, authoritative `defaultMallCtx` / lazy `PDD_HOME` navigation, single (`session.run`) and multi-query (`session.runPlan`) execution, and `hasAuthScopedCookieChange` dirty-check persistence on `session.close()`. Both Live and Fixture modes remain strictly module-isolated (Live never imports `adapter/fixtures/*`; Fixture never imports `patchright`).
- `pdd run` executes multiple merchant sub-queries inside one `MerchantSession` (`spec.runSession`) with pre-auth plan validation (`spec.prepareOpts` -> `E_USAGE` exit 2, `xhr_count: 0` before account/browser work): scheduling and eligibility derive directly from command `withCommand` specs (`allowInRun`, `runExclusive`, `runSharedPage`, `allowAllAccounts`). `concurrent_read` queries (including `diagnose.shop`, `goods.segment`, `promo.roi`, `goods.profit`, `goods.traffic`, `diagnose.after-sales`) run with bounded concurrency (`1..4`, default `3`) sharing the primary session page via single-flight same-origin navigation coalescing, per-query `createPageSession` + child `correlation_id: ${parent}:q${index}` + shared `EndpointClient` wrapped in the session-scoped read-only singleflight cache (`src/services/session-read-cache.js`, caching explicit `readOnly: true` endpoints by `(mallId, name, method, apiUrl, payload)` with `structuredClone` isolation, failure eviction, and invalidation on writes or mall switches); `exclusive_read` (`shops.list`), `write` (`goods.update.*`), and cross-shop `--mall` switches (plus restoring `verifiedMallId` for subsequent default-mall queries) drain in-flight queries and run behind exclusive serial barriers. Command registrars under `src/commands/registry/*.js` lazy-load handler modules via `src/commands/lazy-command.js` so CLI startup and `pdd run` only import referenced commands.
- `pdd doctor` retains its standalone single real-browser `verifyAndSeal` boundary (zero lease, zero writeback, zero relogin) and never routes through `MerchantSession`.
- Diagnosis handlers MUST forward the whole `ctx`（`mallId` 已由 `buildCommandCtx` 提供），preserving `signal`, deadline, client and page-session context instead of building a new context.

## 4. Validation & Error Matrix

| 条件                            | expected behavior                                             |
| ------------------------------- | ------------------------------------------------------------- |
| handler throws `PddCliError`    | error envelope，exit code 来自 error mapping                  |
| handler throws unknown error    | mapped to GENERAL 或对应 infra mapping，仍输出 envelope       |
| option parser rejects a value   | commander `invalidArgument` → `E_USAGE` / code 2，不启动浏览器 |
| command validates usage failure | `ExitCodes.USAGE` / code 2                                    |
| auth expired                    | `ExitCodes.AUTH` / code 3，hint 指向 login/init               |
| partial batch failure           | `ok` 根据 batch contract，exit code 7，`meta.warnings` 可增长 |
| cooperative live operation reaches deadline | one `E_TIMEOUT` envelope; dispose timer and abort listeners |

## 5. Good/Base/Bad Cases

- Good：command handler 只解析 options 并调用 service；runner 统一做 auth、mall、timeout、envelope。
- Base：fixture adapter 下服务返回同形数据，e2e 子进程只断言 envelope 和数据字段。
- Bad：handler 内部 `process.exit(1)` 或 `console.log(JSON.stringify(...))`，绕开 runner finalizer。

## 6. Tests Required

- 命令注册/flags：`test/commands/` 的解析器与命令契约测试（含 `test/commands/run-plan-parser.test.js`、`test/commands/run-command.test.js`）、对应 e2e。
- runner/session/finalizer：`test/commands/runner-deadline.test.js`（deadline 暂停/恢复与清理）、`test/services/merchant-session-lifecycle.test.js`（快失败、并行预检清理、权威 `mallCtx`、延迟 `PDD_HOME`、脏检跳过/落盘）、`test/services/merchant-session-run-plan.test.js`（并发度、独占屏障、跨店切换与恢复）及 output、errors 相关测试；共享 runner/session 改动运行 `npm test`。
- fixture path：`PDD_TEST_ADAPTER=fixture` 的 e2e 子进程测试（含 `test/e2e/run-plan.e2e.test.js`）。
- JSON purity：断言 stdout 只有 envelope，stderr 不影响 envelope 解析；Live/Fixture 模块隔离守卫位于 `test/runtime/command-runtime.test.js`。

## 7. Wrong vs Correct

### Wrong

```js
program.command('foo').action(async () => {
  const data = await runFoo();
  console.log(JSON.stringify(data));
  process.exit(0);
});
```

### Correct

```js
// src/commands/orders/detail.js
export const run = withCommand({
  name: 'orders.detail',
  needsAuth: true,
  needsMall: 'switch',
  async run(ctx) {
    const { sn } = ctx.config;
    if (!sn) {
      throw new PddCliError({
        code: 'E_USAGE',
        message: 'pdd orders detail 需要 --sn <order_sn>',
        hint: '示例：pdd orders detail --sn 85',
        exitCode: ExitCodes.USAGE,
      });
    }
    return getOrderDetailView(ctx.page, sn, ctx);
  },
});
```

## 8. Scenario: Explicit Console Daemon Lifecycle (P2)

### 1. Scope / Trigger

Applies to `src/daemon/run.js`, daemon commands/services, process adapters and daemon lease shutdown. The daemon is started explicitly; ordinary commands and doctor retain their current-process authentication flow.

### 2. Signatures

```js
runDaemon({ signal, components = defaultComponents(), exit, foreground = true, runtimeConfig })
// defaultComponents(): patrol = createPatrol({ persist: savePatrolEnabled }); [createConsoleServer({ patrol }), patrol]
// -> { stopped_reason } | { status: 'already_running' }
// component.start({ signal, ownerTag, log, runtimeConfig }); component.stop();
withCommand({ needsAuth: false, needsMall: 'none', needsBrowser: false, ... })
```

`pdd daemon start|stop|restart|status|run` uses the ordinary runner finalizer. `needsBrowser:false` with `needsAuth:false` skips browser and account resolution in both live and fixture mode. Existing commands keep the default `needsBrowser:true`. `restart` is `stop` (cooperative, 15 s then same-host force kill) followed by `start`; data is the start view plus `restarted` (whether a daemon was stopped), optional `forced`, headline `daemon 已重启` / `daemon 已启动`. The daemon loads code at startup while console static files are read from disk per request, so code updates need a restart.

### 3. Contracts

- `src/daemon/` is a commands-level entry point; its runtime dependencies come through services. Components start in order and stop in reverse order, including a component whose startup failed. P3 defaults to the HTTP component; tests may inject an explicit empty list. HTTP startup publishes `daemon_console_url`, and shutdown clears it only for the current owner.
- Acquire the heartbeat lease, immediately clear stale stop requests, then clean marked orphan browsers. Contention returns `already_running` with exit 0. Heartbeat every 30 seconds renews a 90-second lease, checks stop requests and purges expired console rows. Stop requests are additionally polled every second (capped by the heartbeat interval) so a cooperative stop finishes inside the 15-second stop budget; a pending request runs a full heartbeat first, so a replaced owner still ends with `lease_lost`.
- SIGINT/SIGTERM and platform-specific SIGBREAK (Windows) or SIGHUP initiate shutdown. Daemon run owns these signals instead of the ordinary CLI signal handler. `composeDaemonRuntime` also registers its `closeAll` (closing console sessions and daemon browser) with `registerCloseAllHook` and unregisters idempotently inside `closeAll()`, so fatal `uncaughtException` cleanup still closes daemon browsers. Stop components, close browsers, then atomically release the owned lease and clear its stop request; a replacement owner's request stays intact. A five-second hard deadline calls the injected `exit(1)` (production: `process.exit`).
- `start` clears a stopped instance's stale console address in a short transaction, detaches a hidden process with ignored stdio, sets child mode from the parent composition root (`createLiveBundle` strips `PDD_TEST_ADAPTER`, while `createFixtureDaemonProcessPort` sets `PDD_TEST_ADAPTER: 'fixture'`), calls `unref()` and polls at 200ms for ten seconds. Readiness requires both a valid lease and a published console address. `stop` requests cooperative shutdown and polls at 500ms for fifteen seconds, then rechecks owner token, host and unexpired heartbeat in a short synchronous transaction before killing the pid and deleting only the matching row.
- Status fields: `headline`, `running`, `pid`, `started_at`, `heartbeat_at`, `last_patrol_at`, `console_url`, `patrol_enabled`. `_at` values use Asia/Shanghai local strings; missing values are null. Start adds `started`; stop returns `stopped`, `running` and optional `forced`; run returns `stopped_reason`.
- Fixture-only timing seams: `PDD_TEST_DAEMON_LEASE_TTL_MS` and `PDD_TEST_DAEMON_HEARTBEAT_MS` accept positive safe integers in milliseconds. `parseRuntimeEnv()` + `daemonTimings(parsedEnv)` gate both on `mode === 'fixture'`; invalid values fall back to 90000/30000, and live mode ignores both variables. Timing overrides flow explicitly to infra lease helpers.
- Daemon logs use `channel:'daemon'`; foreground mode tees the existing rotating file destination to stderr through the logger's writable `destination` option. Stdout stays one envelope when the command exits.

### 4. Validation & Error Matrix

| Condition | Result |
| --- | --- |
| Valid lease exists at run/start | Exit 0; no second owned runtime |
| No lease appears within ten seconds | `E_DAEMON_START_TIMEOUT` |
| Heartbeat loses ownership | `stopped_reason:'lease_lost'`; stop without another heartbeat |
| Stop timeout with foreign host | `E_DAEMON_STOP_TIMEOUT`, `reason:'foreign_host'`; no kill |
| Owner changes before forced stop | `E_DAEMON_STOP_TIMEOUT`, `reason:'lease_active'`; preserve replacement |
| Kill fails other than ESRCH | `E_DAEMON_STOP_TIMEOUT`, `reason:'kill_failed'`; retain row |
| Cleanup hangs | Hard exit after five seconds; lease expires by heartbeat TTL |

### 5. Good/Base/Bad Cases

- Good: two starts return the same pid; killing the process leaves a valid heartbeat lease until TTL expiry, after which start acquires a new lease.
- Base: status returns `console_url` only while the lease is valid (null otherwise); `patrol_enabled` reflects configuration even when no round has run.
- Bad: ordinary commands silently spawn a daemon, or old shutdown code clears a replacement owner's stop request.

### 6. Tests Required

- `test/daemon/run.test.js`: stop request, stale request clearing, heartbeat/purge, lease loss, all host signals, abort during startup, partial startup cleanup, hard exit, logger redaction and timing guard.
- `test/services/daemon.test.js`: polling deadlines, same-host force stop, foreign host, replacement owner, expired heartbeat and kill failure.
- `test/adapter/daemon-process.test.js`, `test/adapter/daemon-browser.test.js`: detached options/env and marked-process-only cleanup.
- `test/e2e/daemon.e2e.test.js`: isolated fixture DB, repeat start, status, stop, foreground envelope and process.kill followed by short-TTL takeover. `data-contract-v2.test.js` covers all four commands.
- Runner tests cover pending-action warnings in live/fixture success and error paths, no warning for needsAuth:false, and one `daemon_not_running` per single or batch envelope.

### 7. Wrong vs Correct

```js
// Wrong: pid liveness does not establish daemon ownership.
process.kill(lease.pid);
deleteLeaseUnconditionally();
// Correct: recheck ownership/host/heartbeat while holding a short sync transaction.
withDaemonLeaseOwner(ownerToken, () => forceStopOwnedLease());
```

## 9. Scenario: Opt-In Merchant Patrol (P6)

### 1. Scope / Trigger

Applies to `services/patrol.js`, daemon component wiring, shared deadlines and fixture patrol timing. Patrol is explicitly enabled; each account first runs a browser-free checkLogin probe and only falls back to the ordinary command's browser auth path when relogin may be needed.

### 2. Signatures

```js
createPatrol({ random = Math.random, clock = { now, sleep }, persist }) // -> { start(context), stop(), setEnabled(enabled), isEnabled() }
runPatrolRound({ signal, ownerTag, log, runtimeConfig }, clock)
armDeadline(opts, parentSignal, startedAt) // infra/abort.js; single-lifecycle.js keeps its re-export
withMerchantAuthUpdate(accountId, callback, { timeoutMs: 0, signal, deadlineAt })
autoRelogin.recover({ tx, runtime, authResult, session, authPort, browserPort, seal, commit, clock, retainContext: false })
```

### 3. Contracts

- Start only when `runtimeConfig.patrolEnabled === true`. `setEnabled(enabled)` (console switch) serialises changes: it awaits `persist(enabled)` first and only then starts or aborts the loop, so a failed write leaves the running state untouched; after `stop()` it never restarts. Aborting mid-round follows the stop rules below. Wait a jittered interval before the first round and after each completed round; no overlapping rounds. Delay is `round(patrolIntervalMs * (0.8 + random() * 0.4))`.
- Enumerate enabled merchant accounts in ID order and check sequentially. Acquire each account lease once with `timeoutMs:0`; contention logs info `{ account: slug, code:'patrol_account_busy' }` and skips. Re-check disabled status after acquiring the lease. Account failures log only slug and a fixed error code, then continue.
- Live flow, stage 1 (no browser): unless `tx.state.merchant_auth.last_check.verdict === 'rejected'`, `selectCheckCookiesFromState(tx.state)` -> `probeCheckLogin(cookies, { signal, deadlineAt })`. `verified` ends the account with no browser and no write; `indeterminate` -> `recordMerchantCheck` + `assertMerchantVerified` (fixed-code `E_AUTH_CHECK_INDETERMINATE` warning, no browser, no relogin); `rejected` -> `recordMerchantCheck` then stage 2. `E_AUTH_CANDIDATE_INVALID` from cookie selection/header building (e.g. missing PASS_ID) and a known-rejected state also go to stage 2.
- Stage 2 (browser session): `runtime.ports.browser.withSession({ storageState: tx.state, ownerTag })` -> `checkMerchantSession(..., { mode: 'patrol' })` (`verifyStoredMerchant` via `AuthPort.verifyAndSeal`, `recordMerchantCheck` gated by `authoritative`, and `auto-relogin.recover` with `retainContext: false` on rejection; other results use `assertMerchantVerified`). No homepage navigation or business endpoints.
- A verified check alone retains the saved snapshot: ordinary commands only perform their final snapshot commit after a successful business result. Password relogin keeps its existing verified candidate commit. Rejected/indeterminate checks retain the existing check-recording rules.
- Each account has a 120s deadline. Relogin pauses/resumes it and retains its independent 90s budget. Daemon cancellation remains active throughout; abort closes and awaits the current account browser, releases the lease and skips remaining accounts. An interrupted round leaves the previous completion timestamp intact.
- Complete rounds (including no accounts or all skipped/failed accounts) write ISO `daemon_last_patrol_at`. Status and `/healthz` expose its existing local-time projection.
- Live and fixture patrol share the unified `probeMerchantSession` -> `browserRelogin` -> `checkMerchantSession` -> `auto-relogin.recover` flow under the held lease without nested leases; `AuthPort.authoritative === false` keeps fixture check records non-persisted while successful fixture relogin commits its branded verified candidate through the shared attempt handle (`createFixtureBrowserRuntime` loads zero Patchright). `PDD_TEST_PATROL_INTERVAL_MS` accepts a positive safe integer only in fixture mode; invalid values and live mode use `runtimeConfig.patrolIntervalMs`. It changes timing only; default-disabled patrol stays off.

### 4. Validation & Error Matrix

| Condition | Result |
| --- | --- |
| Disabled/default config | No timer, round, browser or timestamp write |
| Busy account lease | Immediate skip; info with slug and fixed code |
| Rejected auth | Existing breaker, throttle and awaiting-human decisions |
| Healthy session (probe verified) | No browser launch, no state write |
| Indeterminate auth | Record check in live mode; fixed-code warning; no browser, no password attempt |
| Known rejected / PASS_ID missing | Skip or abandon the request probe; browser verify + relogin |
| Account failure / account timeout | Fixed-code warning; next account still runs |
| Daemon stop during account | Abort, await browser cleanup, release lease; no completed-round timestamp |
| Round-level storage failure | `E_PATROL_ROUND_FAILED` warning; retry after the next interval |

### 5. Good/Base/Bad Cases

- Good: challenge creates one human action; the next round does not submit another password attempt.
- Base: an occupied account is skipped while a later enabled merchant is checked.
- Bad: patrol commits a merely checked snapshot as if a business command had succeeded, or acquires a second fixture lease inside the first.
- Bad: treat a request-probe `indeterminate` as rejected and launch a browser relogin on network jitter.

### 6. Tests Required

- `test/services/patrol.test.js`: jitter limits, timing seam guards, strict opt-in, delayed first round, occupied/disabled/consumer skips, sequential request-only probes under leases (no browser on verified/indeterminate), browser relogin for probe-rejected / known-rejected / PASS_ID-missing, unchanged verified revision, check recording, fixed-code failures, cancellation/awaited cleanup, account timeout, throttle and breaker.
- `test/e2e/patrol.e2e.test.js`: offline fixture daemon, one successful password attempt across rounds, challenge -> awaiting-human/open action with no second attempt, timestamps in status/healthz, default-off with a short timing seam.
- Shared deadline/runner/auth storage tests and `npm test -- --maxWorkers=2` after changing this cross-layer flow.

### 7. Wrong vs Correct

```js
// Wrong: a nested lease waits on the patrol's own account lease.
await withMerchantAuthUpdate(id, () => withMerchantAuthUpdate(id, () => {}));
// Correct: run unified probe/recover inside the single held transaction.
await withMerchantAuthUpdate(id, (tx) => probeMerchantSession(tx, runtime), { timeoutMs: 0 });
```
