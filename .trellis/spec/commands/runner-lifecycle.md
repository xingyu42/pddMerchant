# Runner Lifecycle Contract

## 1. Scope / Trigger

适用于修改 `src/commands/_runner.js`、`src/commands/runner/**`、single lifecycle、batch executor、fixture runtime、envelope finalizer、timeout/abort/auth/account/mall wiring。

## 2. Signatures

Runner 相关模块职责：

```text
src/commands/_runner.js                    facade; keep import surface stable
src/commands/runner/envelope-kernel.js     lifecycle presets validation, dynamic command name, timeout budget, single-emit guard
src/commands/runner/envelope-finalizer.js  success/error envelope emission (supports explicit ok/error wrapper for multi-result envelopes)
src/commands/runner/command-ctx.js         ctx assembly and action/daemon warning injection
src/commands/runner/fixture-runtime.js     fixture adapter single-command path
src/commands/runner/single-lifecycle.js    single-account lifecycle; delegates authenticated Live & spec.runSession to MerchantSession; re-exports armDeadline
src/commands/runner/batch-executor.js      batch command execution, pre-auth prepareOpts invocation, partial handling, cooldown attribution
src/services/merchant-session.js           MerchantSession deep module (open / run / runPlan / close) + checkMerchantSession / probeMerchantSession
```

`withCommand(spec)` 的声明形态（`name` 或动态 `command(opts)`、`lifecycle: 'merchant' | 'local' | 'maintenance'`、可选 `allowInRun` / `runExclusive` / `runSharedPage` / `defaultTimeoutMs` / `render` / `prepareOpts` / `isReadOnly` / `runSession`，并在返回函数上挂载 `.runtimeConfigPolicy`、`.lifecycle` 与只读不可配置的冻结 `.spec` 属性供 `pdd run` 计划解析器自省）：

```js
export const run = withCommand({
  name: 'orders.detail',
  lifecycle: 'merchant',
  needsAuth: true,
  needsMall: 'switch',
  async run(ctx) {
    return serviceCall(ctx);
  },
});
```

## 3. Contracts

- 全命令（含 `init`、`login`、`login.consumer`、`doctor`、`account.*`、`config.*`）均纳入 `withCommand()` + `envelope-kernel` 统一收敛，不再存在绕开 runner 直接 `emit()` 的命令或直连 `adapter/` 的非 runner 例外。
- `envelope-kernel` 直接消费 `composeCommandRuntime` 与 `OutputSink`（`emit`、`hasEmitted()`、`streams`），统一生成 `correlation_id`、计算 `latency_ms`、归一化 `noColor`、继承有限父级 `composedRuntime.deadlineAt`（已过期在进入处理器前即按超时中止，否则裁剪为 `min(timeoutBudget, parentRemainingMs)`）并装载协作式超时预算（`timeoutMs ?? defaultTimeoutMs`），保留组合根注入的 `env` 至 `runtime.configOptions`（含 `maintenance` 模式），同时保证进入 `withCommand` 后结果恰好发射一次。
- 三种互斥 `lifecycle` 预设与加载期校验：
  - `merchant`（缺省）：`runtimeConfigPolicy: 'required'`、`needsBrowser: true`、`needsAuth` 默认 `true`、`needsAccount` 默认 `'required'`、`allowAllAccounts` 默认 `true`、`allowInRun` 默认 `needsAuth && !runSession`（如 `goods.publish` 显式设 `allowInRun: false`）、`runExclusive` 默认 `allowAllAccounts === false`（`shops.list` 显式设 `runExclusive: true`）、`runSharedPage` 默认 `!runExclusive`。
  - `local`：`runtimeConfigPolicy: 'required'`、`needsBrowser: false`、`needsAuth: false`、`needsAccount: 'none' | 'optional' | 'required'`、`needsMall: 'none' | 'stored'`（`'stored'` 须配 `'required'`）、`allowAllAccounts: false`、`allowInRun: false`（传入 `--all-accounts` 抛 `E_USAGE`）。兼容规则：`needsAccount: true` 等价 `'required'`；未显式声明 `lifecycle` 时 `needsBrowser: false` 自动归入 `local`。
  - `maintenance`：`runtimeConfigPolicy: 'maintenance'`、`needsBrowser: false`、`needsAuth: false`、`needsAccount: 'none'`、`needsMall: 'none'`、`allowAllAccounts: false`、`allowInRun: false`；`config.*` 在配置损坏时仍可进入并经统一信封返回错误或结果。
  - 加载期立即拒绝非法组合（如 `needsBrowser: false` + `needsAuth: true`、`local` + `needsMall: 'switch'`、`maintenance` 声明鉴权/浏览器/账号/店铺/批量、非 `merchant` 或 `allowInRun: false` 声明 `runExclusive`/`runSharedPage`、`runExclusive: true` 与 `runSharedPage: true` 同时设置、写命令设 `runExclusive: false` 或 `runSharedPage: true`）并抛出 `E_CONFIG_INVALID`。
- `doctor` 固定为 `lifecycle: 'local'`、`needsAccount: 'optional'`、`needsMall: 'none'`（跳过 runner 预启动浏览器，由 `services/doctor.js` 先检查 Chromium 可用性，仅在本地存储可读时打开**单次** `BrowserSession` 并以 `deriveConsumerContext` 串联检查双端；无 `--probe` 选项且不重复返回 `resolvedAccount`）。
- Runner owns exactly-once envelope finalization。
- Runner owns auth state resolution, account context, mall switching, timeout, abort signal, fixture adapter branching。
- `ctx` is the boundary object for command/service code; do not bypass it with global state unless infra owns that state。
- `withCommand` 在路由至 `executeBatch` / `executeSingle` 之前执行可选 `spec.prepareOpts(opts, runtime)`（例如 `pdd run` 在账号解析、租约与浏览器启动前完成执行计划解析与合法性校验）；`spec.runSession(session, runtime)`（如 `pdd run`）在 Live 与 Fixture 两种模式下统一通过 `MerchantSession.open` → `spec.runSession` → `session.close({ persist })` 执行，同时保持 Live/Fixture 模块严格隔离（Live 不加载 `adapter/fixtures/*`，Fixture 不加载 `patchright`）；`spec.isReadOnly(opts)` 决定会话租约预算（缺省由 `spec.allowAllAccounts !== false` 推导）。
- `finalizeSuccess` 支持处理器在保留包装形状 `{ ok, data, error, meta, warnings }` 中显式提供 `ok` 与 `error`，使 `pdd run` 在部分失败（`E_PARTIAL` / exit 7）或全部失败（`E_RUN_ALL_FAILED`）时经同一 finalizer 保留完整 v2 `data`。
- `batch-executor.js` 的限流冷却归因同时检查顶层 `result.error` 与 `pdd run` 子结果 `result.data.results[].error` 中的 `E_RATE_LIMIT`，并在账号间共享冷却状态。
- `single-lifecycle.js` 必须保留 `export { armDeadline } from '../../infra/abort.js'` 兼容导出。
- Batch mode MUST preserve per-item errors (and `data` when a partial account result such as `pdd run` carries both `data` and `error`) and use exit code 7 for partial outcomes。
- Fixture runtime MUST emulate lifecycle enough that command tests exercise the same envelope/error behavior。
- `needsAccount` 默认 `'none'`（`local`）或 `'required'`（`merchant` 鉴权路径），`local` 分支显式声明 `'optional'` 或 `'required'` 时解析本地 merchant 账号并填写 ctx/account meta；`'required'` 缺账号报 `E_ACCOUNT_REQUIRED` / exit 2。
- `needsMall:'stored'` 为显式本地范围声明，runner 不启动浏览器、不探测/切换店铺、不解密登录态、不做认证/重登；service 从 config.mall 或账号 identity 确定存储范围。该能力只新增 opt-in 分支，既有命令、超时、finalizer 与 batch 行为不变。
- 本地成本命令全部 allowAllAccounts:false；goods.profit 使用原有只读认证/多账号循环。回归入口 `test/commands/goods-cost-runtime.test.js`、`test/e2e/goods-cost.e2e.test.js`，共享生命周期必须全量 npm test。

## 4. Validation & Error Matrix

| 条件                            | Runner 行为                                               |
| ------------------------------- | --------------------------------------------------------- |
| action resolves data            | success envelope, exit code 0                             |
| action throws `PddCliError`     | error envelope with mapped exit code                      |
| action is aborted by timeout    | timeout/network/general mapped error; no second envelope  |
| batch has mixed success/failure | partial envelope, exit code 7, warnings/details preserved |
| fixture adapter enabled         | no browser launch; fixture dispatcher supplies payload    |

## 5. Good/Base/Bad Cases

- Good：services receive `ctx` and use its logger/auth/mall context rather than reading process globals repeatedly。
- Base：single command flow has one action and one finalizer path。
- Bad：batch executor prints progress to stdout in `--json` mode or calls process exit directly。

## 6. Tests Required

- Runner finalizer unit tests for success/error/unknown error/partial。
- Abort and timeout tests for no double emission。
- Fixture runtime tests for bypassing real Playwright。
- E2E subprocess tests for actual exit code and stdout envelope。

## 7. Wrong vs Correct

### Wrong

```js
try {
  await action(ctx);
  finalizeSuccess(...);
} catch (error) {
  finalizeError(error);
  throw error;
}
```

### Correct

```js
try {
  const data = await action(ctx);
  return finalizeSuccess(commandName, data, meta);
} catch (error) {
  return finalizeError(commandName, error, meta);
}
```

## 8. Executable Runner Invariants

These invariants are covered by runner contract tests and should stay stable during command runtime refactors:

- `executeSingle(..., { emitResult: true })` MUST emit exactly once on both success and error paths, and the emitted envelope MUST equal the returned envelope.
- `executeSingle(..., { emitResult: false })` MUST return the same envelope shape without calling `emit()`.
- Runtime warnings collected by the runner MUST merge with command result warnings exactly once, preserving runner warnings before result warnings.
- When `timeoutMs` is supplied, command `ctx` MUST include a non-aborted `signal` and numeric `deadlineAt` derived from the command deadline.
- These assertions are observable runner contracts; tests should avoid depending on private call order unless the order is itself the documented contract.

## 9. Batch Orchestration Invariants

These invariants are covered by batch orchestration tests and should remain stable before any `batch-executor.js` policy extraction:

- `withCommand({ needsAuth: true })` with `opts.allAccounts === true` MUST route through batch execution; `needsAuth: false` commands MUST remain on the single-command path.
- `--all-accounts` combined with `--account` MUST fail with `E_USAGE` before account iteration, jitter, or envelope emit. Accounts are enumerated with `listAccounts({ kind: 'merchant' })` (every registered merchant; there is no disabled state); an empty database fails with `E_USAGE` (`No registered accounts found`).
- Single and batch commands MUST NOT launch background auth processes; merchant checks and verified persistence happen within the current command.
- Per-account execution MUST call `executeSingle()` with `emitResult: false`, `allAccounts: false`, no `mall` override, `account: undefined`, and the account-specific `accountId`.
- Inter-account jitter MUST run only between accounts, never after the last account, and MUST receive the batch abort signal.
- Ordinary non-empty batch completion MUST emit exactly once and return the emitted batch envelope.

## 10. Password Relogin Step

Full scenario (state machine, errors, lease rules) lives in [auth-mall-context.md](../adapter/auth-mall-context.md) section 9; this section covers only the runner wiring.

```js
// single-lifecycle.js
armDeadline(opts, parentSignal, startedAt) -> { signal, deadlineAt /* getter */, pause(), resume(), dispose() }
// fixture-runtime.js
appendActionWarnings(spec, runtime); // needsAuth only; pushes getAccountActionWarnings(accountId, slug)
```

- Live: authenticated single commands and `spec.runSession` (`pdd run`) delegate to `MerchantSession` (`src/services/merchant-session.js` + `src/services/merchant-session-runtime.js`). `MerchantSession.open(runtime, { readOnly, headed })` acquires the account lease via `withMerchantAuthUpdate` (`READONLY_LEASE_TIMEOUT_MS = 60000` for read-only, `WRITE_LEASE_TIMEOUT_MS = 15000` for writes, clamped by `deadlineAt`), runs deterministic pre-launch fast-fail (`bound_mall_id` mismatch; `known_rejected` or Live scoped `auth_missing` via `decideRelogin({ decrypt: false })`: `fail` exits with 0 browser launches, `attempt` launches Chromium once directly with device state via `auto-relogin.recover({ session: null, retainContext: true })`), otherwise overlaps `browser.openSession` with browser-free preflight `AuthPort.checkMerchant({ scope: 'shop_read' })` (with rejection-absorbing `tagOutcome` guards and guaranteed teardown on failure/abort/timeout; on preflight `rejected` with relogin allowed, reuses the launched session inside `recover()` and closes the old context). After open, `defaultMallCtx` is built from authoritative `identity` (`source: 'verified_shop_endpoint'`), `PDD_HOME` navigation is deferred strictly to `shops.list` and cross-shop `--mall` switching (same-mall `--mall` short-circuits after `requireMallId`), and `session.close({ persist })` runs `hasAuthScopedCookieChange` dirty-check before conditionally running browser-selected frozen snapshot `verifyAndSeal` + CAS commit (skipping on clean state or cross-shop switch with `auth_state_identity_mismatch`).
- `checkMerchantSession(context, { tx, task, mode, runtime, browser, session })` and `probeMerchantSession(tx, task)` remain exported for `login` and `patrol` flows: `login` records checks and hands rejection back for human authorization; `patrol` runs browser-free `scope: 'login'` liveness via `probeMerchantSession` and enters stage-2 `checkMerchantSession(..., { mode: 'patrol' })` only on rejection/missing `PASS_ID`. Read-only checks bypass `MerchantSession`: `services/doctor.js` calls `AuthPort.verifyAndSeal` directly without a lease, recording, or recovery.
- `pause()` clears the deadline timer and stores the remaining time (throws the timeout error if none is left); `resume()` re-arms with the remaining time and updates `deadlineAt`. Both are no-ops without `--timeout`. In `--all-accounts --timeout` batch mode, each per-account `executeSingle` chains `parentDeadline` from the outer batch deadline (`chainDeadline`), so `pause()`/`resume()` during auto-relogin pauses and resumes both the account and batch timers while keeping user cancellation (`SIGINT` and outer `parentSignal`) live; `dispose()` frees only the per-account timer. Relogin time therefore does not consume either budget.
- Fixture: `executeFixture` checks `AuthPort.checkMerchant` without a lease first; on `rejected`, it enters `withMerchantAuthUpdate`, re-checks `tx.state` inside the lease (reusing any cross-process recovery marker), and delegates to `auto-relogin.recover` with `retainContext: false` (zero Patchright via `createFixtureBrowserRuntime` + `fixturePasswordLogin`). `PDD_TEST_AUTH_INDETERMINATE=1` fails with `E_AUTH_CHECK_INDETERMINATE` without writing SQLite (`authoritative: false`). Successful recovery uses a branded verified candidate and the shared atomic commit handle.
- `appendActionWarnings` runs on both success and error paths in live and fixture mode, before the envelope is built.
- `needsAuth:false` commands never call relogin and never append action warnings.
- 当前账号有 open 待办且 daemon 租约无效时，`appendActionWarnings` 同时附 `{ code:'daemon_not_running' }`；单次 envelope 与 batch 汇总均按该 code 去重。daemon 状态由 `services/daemon.js` 读取，普通命令保持显式后台启动策略。详见 `architecture/runtime-lifecycle.md` 第 8 节。
- Batch mode runs `runAccountLoop` sequentially (`executeSingle` per account) and chains `parentDeadline` so one-at-a-time relogin pauses both timers symmetrically.
- Tests: `test/commands/runner-deadline.test.js` (pause/resume), `test/services/merchant-session-lifecycle.test.js` (fast-fail, parallel preflight teardown, authoritative `mallCtx`, dirty-check persistence), `test/services/merchant-session-run-plan.test.js` (`pdd run` concurrency & barriers), `test/commands/run-command.test.js`, `test/adapter/merchant-auth-lifecycle.test.js`, `test/e2e/password-relogin.e2e.test.js`, `test/e2e/run-plan.e2e.test.js`.
