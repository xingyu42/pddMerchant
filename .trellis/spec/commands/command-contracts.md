# Command Contracts

## 1. Scope / Trigger

适用于新增或修改 `bin/pdd.js`、`src/commands/**`、`src/commands/registry/**`、命令 flags、usage validation、写操作确认逻辑。

## 2. Signatures

**命令 handler（实际模式）** — `src/commands/orders/detail.js`：

```js
import { withCommand } from '../_runner.js';
import { getOrderDetailResult } from '../../services/orders.js';
import { PddCliError, ExitCodes } from '../../infra/errors.js';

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
    // service 返回完整 v2 data 及本次端点调用数
    return getOrderDetailResult(ctx, sn);
  },
});
```

**域注册器** — `src/commands/registry/orders.js`：

```js
import * as list from '../orders/list.js';
import * as detail from '../orders/detail.js';
import * as stats from '../orders/stats.js';

export function register(program, wireAction) {
  const orders = program.command('orders').description('📦 订单管理');
  wireAction(
    orders.command('list').description('订单列表')
      .option('--page <n>', '页码', (v) => Number(v), 1)
      .option('--size <n>', '每页数量', (v) => Number(v), 20),
    'orders.list',
    list.run
  );
  wireAction(
    orders.command('detail').description('订单详情')
      .requiredOption('--sn <sn>', '订单号'),
    'orders.detail',
    detail.run
  );
}
```

**Runner facade** — `src/commands/_runner.js`：

```js
export { executeSingle } from './runner/single-lifecycle.js';
export { withCommand } from './runner/batch-executor.js';
```

常见路径：

```text
bin/pdd.js                         CLI entry：signal/fatal、global options、wireAction（委托 registry/index.js）
src/commands/registry/index.js     统一命令注册入口：registerCommands(program, wireAction, { includeRun }) 与 mergeCommandOptions
src/commands/registry/<domain>.js  域注册器：register(program, wireAction)（含 run.js）
src/commands/<domain>/<action>.js  命令 handler：withCommand({...}) 薄封装（暴露冻结只读 .spec 属性）
src/commands/run.js                pdd run 组合执行计划入口（prepareOpts / isReadOnly / runSession）
src/commands/run-plan.js           Execution Plan 解析、独立 Commander 校验树与并发/屏障调度分类
src/services/<domain>.js           业务逻辑（被 handler 调用）
```

## 3. Contracts

- `withCommand` 通过三种互斥 `lifecycle` 预设收口全部命令（向后兼容：未声明 `lifecycle` 时 `needsBrowser: false` 自动归入 `local`，其余默认 `merchant`；`needsAccount: true` 等价 `'required'`，加载期校验非法组合立即抛出 `E_CONFIG_INVALID`）：
  - `merchant`（默认）：`runtimeConfigPolicy: 'required'`、账号解析/租约、浏览器会话、鉴权复核与切店（支持 `--all-accounts`，写命令显式设 `allowAllAccounts: false`）。
  - `local`：`runtimeConfigPolicy: 'required'`，跳过执行器预启动浏览器与自动鉴权，支持 `needsAccount: 'none' | 'optional' | 'required'` 及 `needsMall: 'none' | 'stored'`（`'stored'` 须配 `'required'`；`doctor` 用 `needsAccount: 'optional'`，`goods.cost.*` 用 `'required'` + `'stored'`，`login` / `account.*` / `daemon`（含 `daemon.link`）用 `'none'`），一律拒绝 `--all-accounts`（`E_USAGE` / exit 2）；交互命令可声明 `defaultTimeoutMs`。
  - `maintenance`：挂载 `runtimeConfigPolicy: 'maintenance'`，跳过运行配置加载、账号解析、SQLite 与浏览器启动，即使本地配置损坏也可运行，并拒绝 `--all-accounts`。
- Global flags include `--json`、`--no-color`、`--timeout <ms>`、`--mall <id>`、`--headed`、`--verbose`。
- Command handlers MUST wrap with `withCommand()` and register via `wireAction`；`bin/pdd.js` 读取 handler 上的 `runtimeConfigPolicy`（缺省 `'required'`）并通过 `composeCommandRuntime` + `OutputSink` 实现两阶段防重复发射（进入 `withCommand` 后由统一 `envelope-kernel` 单次终结，未进入前的 Commander 解析错误由 `bin/pdd.js` 兜底发射）。
- `pdd config show/set/unset/validate` 使用 `withCommand({ name: 'config.*', lifecycle: 'maintenance', ... })`（自动挂载 `runtimeConfigPolicy: 'maintenance'`），跳过运行配置、账号、SQLite 与浏览器生命周期，即使本地 JSON 损坏也可安全诊断或修复。
- `pdd doctor` 使用 `lifecycle: 'local'`、`needsAccount: 'optional'`、`needsMall: 'none'`，委托 `src/services/doctor.js`（`diagnoseEnvironment`）先检查 Chromium 可用性再按需开启**单次** `BrowserSession`（Chromium 缺失时 0 浏览器返回 `E_CHROMIUM_MISSING`，双端已配置时仅 1 次浏览器通过 `deriveConsumerContext` 串行核验）；无 `--probe` 选项，不在 `data` 中重复返回 `resolvedAccount`，并零直接导入 `adapter/`。
- Required options MUST fail before service execution and map to `ExitCodes.USAGE`。
- Goods write commands (`status`、`price`、`stock`、`title`、`batch`、`draft submit`、`draft delete`、`draft update`) MUST require `--confirm` for real writes；without it return dry-run data。
- `pdd goods draft { list | get | update | submit | delete }` (`src/commands/goods/draft/register.js`, `src/commands/goods/draft/*.js`, `src/services/goods-draft.js`, `src/services/views/goods-draft.js`) manages existing commit drafts via `goods_commit_id` separately from `goods update` and sets `allowInRun: false` on all 5 commands. `list` and `get` allow `--all-accounts`; `submit`, `delete`, and `update` reject `--all-accounts`. `--goods-id`, `--commit-id`, and `--cost-template` parse via `positiveIdArg` (`/^[1-9]\d*$/`, supporting `> Number.MAX_SAFE_INTEGER` strings). Omitting `--commit-id` resolves uniquely from `goods.draft.list` (0 → `E_NOT_FOUND`, `> 1` → `E_BUSINESS` listing `commit_ids`). `submit` (both dry-run and `--confirm`) and `update --title` pre-flight block empty or overlong titles (`measureDraftTitleWidth`, ASCII=1 / non-ASCII=2, max `60`, `E_BUSINESS` `detail.issue = 'title_too_long'`). `update` requires at least one of `--title` or `--cost-template`, validates `--cost-template` against `goods.publish.cost_template_list`, reconstructs full `action/edit` payloads from `query/commit/detail` + `template/mall` (failing closed if required round-trip fields are missing), and re-reads `query/commit/detail` after saving.
- Price input is yuan: `goods update price` requires `--goods-id <id>` (safe positive int `<= Number.MAX_SAFE_INTEGER`), `--sku-id <id>` (`/^[1-9]\d*$/` string via local `skuIdArg`), `--price-yuan <元>` (group price, raw string — no `Number` coercion), and `--single-price-yuan <元>` (single price, raw string), with optional `--market-price-yuan <元>` (raw string) and `--confirm` (default dry-run); `preserveParseErrorCommand` preserves `commandName` on parse failures. Amounts are parsed exactly by `parseYuanToFen` (`> 0`, at most 2 decimals, hint `单位为元，例如 29.9`) and must satisfy `single_fen >= group_fen + 100`; when `market_price_yuan` is provided, it must be strictly `> maxSingleFen` (otherwise omitted from payload, never auto-raised). The removed cents option `--price` is rejected by commander (exit 2). Upstream receives fen (`multi_price`, `price`, optional `market_price`) and string `sku_id`.
- `goods update batch` price changes keep `{ goods_id, field: "price_yuan", value }` (`value` = group yuan, number or string) and require `sku_id` (`/^[1-9]\d*$/` string or safe positive int converted to string; unsafe integers rejected with string hint) and `single_price_yuan`, with optional `market_price_yuan` (`null`/`undefined` treated as omitted); `field: "price"` → `E_USAGE` exit 2 whose hint shows the new format. `parseChangesJson` uses a `JSON.parse` reviver (`context.source`) to reject unsafe bare integer literals for `goods_id`/`sku_id` with `E_USAGE` before rounding, and forwards `sku_id`/`single_price_yuan`/`market_price_yuan` only when `Object.hasOwn`. All items are validated before the first write: same-`goods_id` `price_yuan` items merge into one `sku_info_list` request (serial across different goods; `market_price_yuan > maxSingleFen` checked over the merged group). Pre-write `E_USAGE` rejections (0 requests): duplicate `(goods_id, sku_id)`, conflicting `market_price_yuan` within the same `goods_id` (present vs omitted or differing fen), or same-`goods_id` `price_yuan` interleaved with another write field (`firstIndex < otherIdx < lastIndex`). `planned[]` and `results[]` preserve input order; `meta.xhr_count` uses real logical `requestCount` (`0` on dry-run).
- A positive `fail_goods_num` receipt behaves by command boundary: single `goods.update.price` throws `PddCliError` (`E_BUSINESS`, exit 6, sanitized `fail_comment` or fallback count message, `error.xhrCount = 1` forwarded by `finalizeError` in `src/commands/runner/envelope-finalizer.js` so `meta.xhr_count` stays `1`; other errors remain `0`); on confirmed success its `headline` adds the audit-lock hint (`提交已受理，价格变更可能需要平台审核后生效；审核期间同一商品暂不能重复改价`). In `goods.update.batch`, a goods-level failure (`fail_goods_num > 0` or thrown error) marks all indices in that merged `price_yuan` group `ok: false` with the sanitized goods-level message (no fake SKU attribution), adds the audit hint when any `price_yuan` group succeeded, and preserves exit `0` (all ok), `7` (mixed, via `meta.exit_code`), or `6` (all failed) with top-level `ok: true`. For `stock` / non-price items, `fail_goods_num > 0` continues to count as a failed batch item (`E_BUSINESS`) even when `success: true`.
- Write echo (dry-run and confirmed) shape: `{ headline, goods_id(string), field, value, [sku_id], dry_run, [result: { success, failed_count }], mall_id }`; for `price_yuan`, echo also includes `price_yuan`, `single_price_yuan`, and optional `market_price_yuan` (omitted when unset, all numeric yuan). `field` equals the batch field name (`status|price_yuan|stock|title`); price `value` is yuan; status `value` is the Chinese action (`上架|下架`) while the upstream payload keeps `onsale|offline`. Batch: dry-run `{ headline, planned[], count, dry_run, mall_id }` (headline notes merged request count when `operations.length < planned.length`), confirmed `{ headline, succeeded, failed, results[{ goods_id, field, ok, error_code?, message? }], dry_run, mall_id }`; partial exit 7 via `meta.exit_code`.
- Command handlers stay thin: call one service function that returns the full v2 `data` (or `{ data, warnings }`). Option values are parsed and validated in the registrar at commander parse time (`src/commands/option-parsers.js` helpers, `Option.choices`), so usage errors exit 2 before any browser starts; usage checks of CLI options inside services are legacy (`src/services/goods.js`), never a precedent. Projection, unit conversion, labels and headline live in `src/services/` + `src/services/views/`, never in commands。
- Every success `data` MUST include a factual Chinese `headline: string[]` (默认 1–3 句；包含独立附加区块或异常补充行时允许最多 4 句). Headlines state counts, states and data availability only — no advice, scores, rankings or good/bad wording.
- Config `set/unset` MUST NOT require `--confirm`; they only edit the reversible project-local sparse override after strict Schema validation and atomic-write checks。
- 全部注册命令（含 `login`、`login.consumer`、`doctor`、`account.*`、`config.*`、`daemon.*` 与全部业务域命令）均经 `withCommand()` 与统一 `envelope-kernel` 执行；handler 返回纯 v2 `data`（或 `{ data, warnings?, meta? }`），由 `src/services/views/*` 投影并经 `OutputSink` 精确发射一次，不存在直接调用 `emit()` 或直连 `adapter/` 的非 runner 命令例外。
- `goods segment`, `promo roi`, and `diagnose` return factual statistics and data-quality hints only. No operating advice, health scores, tiers, or promo quality classifications. `action plan` and `--break-even` are removed and must fail as usage errors.
- 消费定位约定：业务查询与经营报表命令（`orders *`、`goods *`、`promo *`、`diagnose *`、`run`）以 AI Agent `--json` 消费为第一优先级，字段与结构优先服务 JSON 清晰度与上下文 Token 效率，终端直读保留 `headline` 速览与通用表格兜底；运维与环境命令（`login`、`doctor`、`account *`、`config *`、`daemon *`、`shops *`）优先兼顾人类终端直读体验。

## 4. Validation & Error Matrix

### Batch Execution Plan (`pdd run`)

- `pdd run` 为单进程多查询商家命令入口（`lifecycle: 'merchant'`, `needsAuth: true`, `needsMall: 'none'`, `allowAllAccounts: true`；顶层传 `--mall` 记 `unused_flag_mall` 告警），通过 `src/commands/run.js`（`prepareOpts` / `isReadOnly` / `runSession`）、`src/commands/run-plan.js` 与 `src/services/merchant-session.js` 在单个 `MerchantSession` 内共享 1 次浏览器冷启、1 次前置预检与 1 个 `EndpointClient` 限流器执行多条子查询（Live 与 Fixture 均统一走 `MerchantSession`）。
- 支持两种互斥输入形式：
  - 简写模式：`pdd run <command...> [--concurrency <1..4>]`（使用点号命令名，如 `orders.list goods.list`）。
  - 结构化计划：`pdd run --plan <file|-> [--concurrency <1..4>]`（文件路径按当前工作目录解析，`-` 从 stdin 读取；接受 JSON 数组或 `{ concurrency?, queries }` 对象；1–50 条，UTF-8 ≤ 1 MiB；CLI `--concurrency` 优先于计划内 `concurrency`）。
- 每条子查询支持 `{ id?, command, args?, mall? }` 或 `{ id?, argv, mall? }`（`mall` 与 `args` 内 `--mall` 互斥；缺省 `id` 在命令唯一时取命令名，重复时取 `<command>#<序号>`；显式 `id` 须非空且唯一）。
- 零重复校验与前置全量拦截：解析器通过 `registerCommands(..., { includeRun: false })` 为每条子查询创建全新的静默隔离 Commander 实例（`exitOverride`、`from: 'user'`，子查询级仅开放 `--mall <id>`），防止累加型参数串味并完整复用各命令的 `argParser`、`.choices()`、`.conflicts()`、`.requiredOption()` 与 `preAction` 钩子。所有计划校验在 `prepareOpts` 阶段（早于账号解析、租约与浏览器启动）执行，以下输入统一返回 `E_USAGE`（退出码 `2`，`xhr_count: 0`）：空/超限/非法 JSON 计划、重复 `id`、嵌套 `run`、未知命令、非法子选项、排除命令（`goods.publish` 与全部 `local`/`maintenance` 命令）、顶层 `--headed`、子查询内禁用的全局标志（`--account`、`--all-accounts`、`--headed`、`--json`、`--timeout`），以及 `--all-accounts` 组合中包含任意 `allowAllAccounts === false` 的写命令（`goods.update.*`）。
- 会话内调度与串行屏障（`RUN_SCHEDULE_CATEGORIES`，由各命令 `withCommand` spec 中的 `allowInRun` / `runExclusive` / `runSharedPage` 与 `allowAllAccounts` 驱动，零硬编码命令名集合）：
  - `concurrent_read`：普通只读查询（含 `diagnose.shop`、`goods.segment`、`promo.roi`、`goods.profit`、`goods.traffic`、`diagnose.after-sales` 等全部基于 `PDD_HOME` `page-api` / `yingxiao-api` 的零跳转读命令）按 `concurrency`（`1..4`，默认 `3`）有界并发并共享会话主标签页（`sharedPage: true`，经同源导航单飞合并）；每条查询保持独立 `createPageSession` + 独立 `warnings[]` + 子 `correlation_id: ${parent}:q${index}` + 共享 `EndpointClient` 与会话级只读 singleflight 缓存（仅对显式 `readOnly: true` 端点按 `(mallId, endpoint.name, method, apiUrl, payload)` 合并在途并复用克隆结果，遇写操作或跨店切换清空，失败不缓存），结束后在 `finally` 回收页面会话。
  - 独占串行屏障（排空在途并发后独占执行）：`exclusive_read`（声明 `runExclusive: true` 的 `shops.list`）、`write`（`allowAllAccounts: false` 的 `goods.update.*`），以及跨店 `--mall` 切换和后续缺省 `--mall` 查询恢复至 `verifiedMallId`。
  - 排除规则：命令通过 `allowInRun: false`（如 `goods.publish`）或 `runSession`（`run`）自声明排除出 `pdd run`。
- 退出码与特殊子命令透传：无写命令时按只读租约预算（上限 60 s）获取租约，含写命令时按写租约预算（15 s）；对 `goods.update.batch` 等通过 `{ data, meta: { exit_code: 6 | 7 } }` 报告部分/业务失败而不抛错的子命令，按 `meta.exit_code` 标记 `ok: false`、保留 `data` 并映射为 `E_BUSINESS` / `E_PARTIAL`；顶层聚合退出码与 v2 `results[]` 信封见 [envelope-errors-output.md](../infra/envelope-errors-output.md)。
- `skills/pdd-cli/SKILL.md` 的 ```` ```bash ```` 示例块中，`pdd run` 必须使用点号命令名（`pdd run orders.list goods.list --json`）或 `--plan <plan.json|->`，避免被 `command-docs.test.js` 误解析为未注册子命令。
- 验证：`test/commands/run-plan-parser.test.js`、`test/services/run-view.test.js`、`test/services/merchant-session-run-plan.test.js`、`test/commands/run-command.test.js`、`test/e2e/run-plan.e2e.test.js` 与 `test/contract/data-contract-v2.test.js`（覆盖简写、`--plan` 与 `--all-accounts`）。

### Orders After-Sales

- `orders after-sales` 为只读命令，使用普通鉴权与切店流程，支持 `--all-accounts`。`--days` 接受 1–365 的整数，未传时保留 `undefined`。`--since` / `--until` 接受有效的 `YYYY-MM-DD`（北京时间自然日首秒 / 末秒）或非负 Unix 秒整数，与 `--days` 互斥。`--until` 须配合 `--since`；仅传 `--since` 时截止到当前秒，起点须不晚于截止时间。
- `--sn` 去除首尾空白后须非空，与正整数 `--goods-id` 互斥。`--status` 为 `all|open|refunded|closed`，`--type` 为 `all|refund|return_refund|exchange|resend|repair`，均默认 `all`；可选 `--with-delivery` 与 `--max-track-fetches <n>`（1–500 整数，默认 50，须配合 `--with-delivery`）。格式、枚举、互斥与起止组合均在选项解析或 `preAction` 中校验；错误保留 `command: orders.after-sales`，返回 `E_USAGE` / exit 2，`xhr_count` 为 0，早于运行时配置与鉴权。加 `--with-delivery` 时截断提示并入 `headline[0]`，保持 `headline` 不超过 3 行。
- JSON 为单行 v2 信封，文本模式显示摘要和售后单表格。窗口、分页、原因汇总与降级见服务契约的 After-Sales Case Reporting 小节。
- `orders detail --sn <sn> [--with-track]` 对 `--sn` 执行解析阶段去空白非空校验（`nonEmptyStringArg` + `preserveParseErrorCommand`），自动补充 `after_sales_cases` 与 `hints`，沿用只读、鉴权、切店及批量模式。无 `--with-track` 且无售后标识时只请求一次详情（`meta.xhr_count: 1`）；成功时该计数包含本次逻辑端点调用，可选调用失败也计入。命中售后单或关联列表失败降级时，在既有三行 `headline` 后追加一行；加 `--with-track` 时正向轨迹结论并入第 3 行、退货耗时并入第 4 行，保持 `headline` 在 3–4 行内。

### Goods List & Low Stock

- `goods list` 为普通 needsAuth + mall switch 只读命令，支持 `--page`、`--size`、`--status onsale|offline`、`--goods-id <id>`（可重复或逗号分隔，经 `goodsIdListArg` 解析期校验）、`--keyword <text>`（经 `nonEmptyStringArg` 解析期校验）、`--with-skus`（默认 `false`）与 `--low-stock [threshold]`（默认阈值 `10`，默认 `--size 50`），兼容 `--all-accounts`。
- 默认模式保持紧凑输出（`items[]` 省略 `skus` 键，`headline` 1–2 行）；开启 `--with-skus` 后仍在同一条请求内返回（`meta.xhr_count: 1`），`items[]` 展开 5 字段 `skus[]`（缺失/非数组 `sku_list` → `null`，区别于 `[]`），并在 `items.length > 0` 时于 `headline` 末尾追加 1 行规格统计（保持总行数 `<= 3`）。
- `goods list --low-stock [threshold]` 共享商品基础视图并支持 `--status onsale|offline`，在 `skus[]` 中同步透出 `out_sku_sn` 与 `low_stock`；低库存判定与告警计数规则不变。
- 验证：`test/services/goods-view.test.js`、`test/services/goods-list-contract.test.js`、`test/e2e/goods-list.e2e.test.js`、`test/e2e/goods-low-stock.e2e.test.js`、`test/e2e/business-contract.e2e.test.js` 与 `test/contract/data-contract-v2.test.js`（覆盖 `goods.list`、`goods.list --with-skus` 与 `goods.list --low-stock`）。

### Goods Cost / Profit

- `goods cost set/list/remove/import` 使用 `needsBrowser:false,needsAuth:false,needsAccount:true,needsMall:'stored',allowAllAccounts:false`；只读本地账号与成本，跳过 auth-state 解密/在线认证/重登/daemon。有效 mall 参数（含运行配置默认）优先，否则账号 identity。
- 成本写命令 `set/remove/import` 缺 confirm 预演，xhr_count 为 0，所有输入先验证；confirm 仅写 SQLite。金额 flags 保持字符串，parseYuanToFen 接受 >=0、最多两位小数；原 price >0 规则不变。goods_id 保留字符串精度。
- import 的 `<file>` 从 config.args[0] 读取，格式为 UTF-8 JSON 数组，整批拒绝/整批事务；E_COST_IMPORT_INVALID / exit 2 的 detail.row_errors 为 1-based 记录序号，语法损坏 row:null，省去物理行号。
- `goods profit` 保留普通 needsAuth + mall switch 生命周期；days 默认 30，仅整数 1–90，非法为 E_USAGE / exit 2。传入 `--goods-id` 时按单品口径统计（`orders.list` 下推 `goodsId`，运费险按目标商品订单号 `orderSnList` 每批 100 单查询并在 0 单时短路，`summary` 仅汇总目标商品且 `shop_promo_spend_yuan` 为 `null`）；列表/summary 及 quality 的固定键由 views/goods-profit.js 拥有。
- 验证：`test/commands/goods-cost-runtime.test.js`、`goods-cost-contract.test.js`，`test/e2e/goods-cost.e2e.test.js`、`goods-profit.e2e.test.js`，以及五个命令的 data-contract-v2 用例。共享 runner 改动运行 npm test。

### Goods Receipt

- `goods receipt` 为普通 needsAuth + mall switch 只读命令，允许 `--all-accounts`。`--size` 用 `integerArg(1, GOODS_PRICE_MAX_PAGE_SIZE)`、`--caliber` 用 commander `Option.choices(Object.keys(RECEIPT_CALIBERS))`、`--goods-id` 用 `goodsIdListArg`（可重复 / 逗号分隔、去重、正整数），均在解析阶段拒绝（commander.invalidArgument → E_USAGE / exit 2，`xhr_count` 0，不启动浏览器）。可选值与上限只从 service 导出的 `RECEIPT_CALIBERS` / `GOODS_PRICE_MAX_PAGE_SIZE` 派生。
- 验证：`test/commands/numeric-options.test.js`（解析器）、`test/e2e/goods-receipt.e2e.test.js`、`test/adapter/goods-price-contract.test.js`、`test/services/goods-receipt.test.js` 及两个口径的 data-contract-v2 用例。

### Diagnose After-Sales

- `diagnose after-sales` 为普通 needsAuth + mall switch 只读命令（兼容 `--all-accounts` 与 `pdd run` `sharedPage: true`），通过 `withReportDays(AFTER_SALES_QUALITY_REPORT)` 校验 `--days`（1–30 整数，默认 7，非法在解析期返回 `E_USAGE` / exit 2、`xhr_count: 0`）。
- 从 `PDD_HOME` 通过 `page-api` 调用 `/sydney/api/saleQuality/{getReadyDate,querySaleQualityDetailInfo,querySaleQualityList,querySaleQualityTopGoodsDetailList}` 输出数据中心宏观售后 `snapshot`、`trend`（按窗口裁剪并升序）与近 30 日高退款商品 `top_goods`；`trend` 与 `top_goods` 独立可选降级为 `null` 并附 `hints`（`status` 切换为「数据不完整」）。
- 验证：`test/adapter/sale-quality-contract.test.js`、`test/services/sale-quality.test.js`、`test/e2e/sale-quality.e2e.test.js`、`test/contract/data-contract-v2.test.js` 与 `test/contract/command-docs.test.js`。

### Goods Reviews

- `goods reviews` 为普通 needsAuth + mall switch 只读命令。`--days` 用 `withReportDays(GOODS_REVIEWS_REPORT)`（1–365 整数，默认 30）、`--goods-id` 用 `goodsIdArg`（单个正整数，返回字符串）、`--stars` 用 `starsArg`（1–5 逗号分隔，去重升序，返回字符串数组）、`--all` 与 `--min-length <n>`（`integerArg(1)`）在命令注册器通过 Commander `Option.conflicts()` 声明互斥（`--all` conflicts `minLength`，`--min-length` conflicts `all`）；非法选项值与互斥组合均在解析阶段由注册器与 `option-parsers.js` 独占拒绝，服务层不重复校验 CLI 选项（`commander.invalidArgument` / `commander.conflictingOption` 经 `preserveParseErrorCommand` 保留 `commandName` 并在 `bin/pdd.js` 映射为 `E_USAGE` / exit 2，`xhr_count` 0，不启动浏览器）。缺省为全店全部星级并默认启用 **Substantive Review** 确定性过滤；采集、过滤与输出契约见 `services/domain-service-contracts.md` 的 Customer Service and Reviews。
- 验证：`test/commands/numeric-options.test.js`、`test/e2e/reviews.e2e.test.js`、`test/services/reviews.test.js`、`test/services/reviews-view.test.js`、`test/adapter/reviews-contract.test.js` 及 `goods.reviews`（默认 / `--all` / `--min-length`）的三条 `data-contract-v2` 用例。

| 输入条件                                                   | 结果                                                  |
| ---------------------------------------------------------- | ----------------------------------------------------- |
| missing required flag such as `--sn`                       | usage error，exit code 2                              |
| invalid option parser value or conflicting options (e.g. `--all` with `--min-length`) | `commander.invalidArgument` / `commander.conflictingOption` with preserved `commandName` → `E_USAGE`，exit code 2，`xhr_count` 0 |
| invalid enum such as goods status outside `onsale/offline` | usage/business error by boundary，no platform write   |
| write command without `--confirm`                          | dry-run response，exit code 0 unless validation fails |
| malformed JSON for `--changes`                             | usage error，message names the bad flag               |
| removed `--price` / missing `--sku-id` or `--single-price-yuan` / invalid yuan (`<=0`, >2 decimals) / `single < group + 1.00` / `market_price <= maxSingle` / unsafe ID | usage error (`E_USAGE`), exit code 2, `xhr_count` 0, no platform write |
| batch item `field: "price"` / unsafe bare int literal for `goods_id` or `sku_id` / duplicate `(goods_id, sku_id)` / conflicting `market_price_yuan` / interleaved same-goods writes | usage error (`E_USAGE`), exit code 2, `xhr_count` 0, no platform write |
| single `goods.update.price` confirmed receipt has `fail_goods_num > 0` | `E_BUSINESS`, exit code 6, `ok: false`, sanitized `fail_comment`, `meta.xhr_count: 1` |
| service throws `PddCliError`                               | runner finalizes mapped envelope                      |
| runtime config layer invalid                               | ordinary command fails `E_CONFIG_INVALID`; config maintenance command remains reachable |
| config local JSON damaged                                  | `set/unset` refuse overwrite; `validate` reports safe layer issue |

## 5. Good/Base/Bad Cases

- Good：`orders detail --sn <sn>` validates `sn` in command layer, then calls service。
- Base：`goods list --page --size --status [--with-skus] [--low-stock [threshold]]` normalizes option types before service；默认省略 `skus` 键，开启 `--with-skus` 时单次 XHR 展开 5 字段 `skus[]` 并控制 `headline` 不超过 3 行，开启 `--low-stock` 时筛选低库存/缺货商品并展开带 `low_stock` 标记的 `skus[]`。
- Bad：command handler catches errors and prints human messages itself；runner loses exit code mapping。

## 6. Tests Required

- Command registration/flags: smoke or e2e invoking `node bin/pdd.js ... --json`。
- Usage validation: assert exit code 2 and envelope error shape。
- Write dry-run/confirm: assert no submit endpoint in dry-run and correct write path with confirm fixture。
- Price unit & receipt: assert the upstream payload (mock dispatcher call boundary) receives fen and string `sku_id`, e.g. `--price-yuan 29.9 --single-price-yuan 39.9` → `multi_price: 2990, price: 3990` (optional `market_price` omitted when unset), dry-run has `xhr_count: 0`, confirmed `fail_goods_num > 0` exits 6 with `meta.xhr_count: 1`, and batch merges same-`goods_id` SKUs with accurate `meta.xhr_count`.
- Every registered command MUST be covered by `test/contract/data-contract-v2.test.js` (see `standards/testing.md`)。
- JSON purity: stdout parses as one JSON object; diagnostics stay out of stdout。

## 7. Wrong vs Correct

### Wrong

```js
// ❌ 直接 action + console.log，绕过 runner/envelope
program.command('price').action(async (options) => {
  await updatePrice(options);
  console.log('ok');
});
```

### Correct

```js
// ✅ withCommand 封装（src/commands/goods/update/handlers.js），返回纯数据由 runner 包装 envelope
export const GOODS_UPDATE_HANDLERS = Object.freeze({
  price: withCommand({
    name: 'goods.update.price',
    needsAuth: true,
    needsMall: 'switch',
    allowAllAccounts: false,
    async run(ctx) {
      const { goodsId, priceYuan, skuId, singlePriceYuan, marketPriceYuan, confirm } = ctx.config;
      const data = await executeGoodsWrite(ctx, {
        field: 'price_yuan',
        goodsId,
        value: priceYuan,
        skuId,
        singlePriceYuan,
        marketPriceYuan,
        confirm,
      });
      return { data, meta: { xhr_count: data.dry_run ? 0 : 1 } };
    },
  }),
});
```
