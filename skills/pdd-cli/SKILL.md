---
name: pdd-cli
description: 操作拼多多商家后台（pdd CLI）：批量组合查询（pdd run），查订单、售后与退款原因、商品与库存、推广 ROI、经营报表（体验星级、客服、评价、流量、省级地域分布），录入成本并核算净利润，改价、库存、上下架与上货写操作，多账号切换、运行配置与登录失效处理。
user-invocable: true
metadata:
  openclaw:
    requires:
      bins: [node]
---

# pdd-cli

`pdd` 驱动 Chromium 打开拼多多商家后台，通过页面签名客户端或 XHR 拦截获取数据并输出单行 JSON envelope。

## 调用

已执行 `npm link` 时在任意目录运行 `pdd`；否则在仓库根目录改用 `node bin/pdd.js`。始终加 `--json`：

```bash
pdd [全局选项] <command> [options] --json
```

- **全局选项位置**：`--json` 置于命令前或末尾均可；其余全局选项写在子命令前：`--timeout <ms>` / `--mall <id>` / `--account <slug>` / `--consumer-account <昵称|手机号|slug>` / `--all-accounts` / `--headed` / `--verbose` / `--no-color`。各命令参数以 `pdd <command> --help` 为准；路径基准见 [operations.md](operations.md)「环境、数据与代理」。
- **同账号多项查询**：同一商家账号一次需拉取多项数据时，合并为单条 `pdd run` 计划执行（共享 1 次冷启、1 次预检与 1 个限流器），避免并行启动多个 `pdd` 进程争抢账号租约触发 `E_LOCK_TIMEOUT`。租约等待上限与排障见 [operations.md](operations.md)「同账号并发与 `pdd run`」。

## 读取结果

```json
{"ok":true,"command":"orders.list","data":{"headline":["近 7 天共 22 单，本页 20 单"],"items":[],"total":22,"mall_id":"900001"},"error":null,"meta":{"v":2,"exit_code":0,"latency_ms":812,"warnings":[]}}
```

- `ok:false` 时 `error` 含 `code` / `message`，可能带 `hint` / `detail`；普通单命令失败时 `data` 为 `null`，`--all-accounts` 与 `pdd run` 在部分/全部失败时仍保留结构化 `data`。`meta.warnings` 可能带待办事项（如 `account_action_required`、`daemon_not_running`）。
- `data` 恒为对象并含 `headline`；键名 snake_case；金额 `_yuan`（元）；比率 `_pct`（0–100）；时间 `_at`（北京时间 `YYYY-MM-DD HH:mm:ss`）；未知枚举显示 `未知(<code>)`；ID/单号为字符串。
- `--all-accounts` 返回 `{ headline, accounts: { <slug>: { ok, data?, error?, latency_ms } }, summary }`；若单账号内 `pdd run` 部分失败，该账号同时保留 `data` 与 `error` 并向上传播退出码 `7`。
- `pdd run` 返回 `{ headline, results: [{ id, command, ok, exit_code, data, error, warnings, latency_ms, xhr_count }], summary: { total, attempted, succeeded, failed }, mall_id }`（`results[]` 严格保持输入顺序）；部分失败（含 `goods.update.batch` 内部返回退出码 `7` 或中断未跑完）返回退出码 `7`（`E_PARTIAL`）并保留全部成功子项数据，全部失败返回最高严重级退出码（`E_RUN_ALL_FAILED`）。

| 退出码 | 含义 | 处理 |
|---|---|---|
| 0 | 成功 | 检查 `meta.warnings`；如有待办按 [operations.md](operations.md) 处理 |
| 1 | 通用错误 | 读 `error.message` 与 `error.hint`（daemon 启停超时、端口占用等） |
| 2 | 参数错误 | 按 `error.message` 修正参数 |
| 3 | 鉴权 | 按 [operations.md](operations.md) 分辨 `error.code` 并引导登录或控制台处理 |
| 4 | 限流 | 连续 3 次 429 触发 5 分钟全局冷却，等待后重试 |
| 5 | 网络 | 含 `E_AUTH_CHECK_INDETERMINATE`（登录态仍可能有效），稍后重试 |
| 6 | 业务错误 | 如店铺无权限或字体混淆拒识，按提示转告用户 |
| 7 | 部分成功 | 逐项检查结果（`--all-accounts` 的 `accounts` 或 `pdd run` 的 `results[]`） |

### 转述结果

- 以 `data.headline` 开头；细节用字段中文含义转述；`null` 说「数据不可用」；诊断 `status`（`数据完整` / `数据不完整`）仅陈述完整性，`hints` 与截断标记原样转述。
- 只输出事实数字与口径，把经营判断、评分、保本 ROI 和建议留给用户。
- 转述 `diagnose *`、`orders stats`、`orders after-sales`、`orders detail`、`goods list`、`goods segment`、`goods traffic`、`goods profit`、`goods receipt`、`goods reviews` 前先读 [reports.md](reports.md)，按其中口径与必附说明转述。

## 命令

### 批量组合查询

```bash
pdd run orders.list goods.list --json                                  # 简写点号命令，在单次会话内并发查询
pdd run --plan <plan.json|-> [--concurrency 3] --json                  # 从文件或 stdin 读取结构化查询计划
```

`--plan` JSON 示例（也可直接传 `queries` 数组；1–50 条，UTF-8 ≤ 1 MiB）：

```json
{
  "concurrency": 3,
  "queries": [
    { "command": "orders.list", "args": ["--size", "20"] },
    { "id": "shop-b-goods", "command": "goods.list", "args": ["--with-skus"], "mall": "900002" }
  ]
}
```

- **调度方式**：全部常规只读查询（含 `diagnose.shop`、`goods.segment`）按 `--concurrency 1..4`（默认 `3`，CLI 参数优先于计划内 `concurrency`）有界并发并共享主标签页，同会话内重叠的只读请求自动 singleflight 去重缓存；`shops.list`、写命令（`goods.update.*`）与跨店 `--mall` 切换经独占串行屏障执行并清空读缓存。
- **计划写法与前置校验**：`--plan <file|->` 与位置命令互斥（文件按当前工作目录解析，`-` 从 stdin 读取）；每条子查询支持 `command + args?` 或 `argv`，可选 `id`（省略时唯一取命令名、重复取 `<command>#<序号>`）与 `mall`（与 `args` 内 `--mall` 互斥）。全部子查询在启动浏览器前完成参数校验，非法计划直接返回 `E_USAGE`（退出码 `2`、`xhr_count: 0`）。
- **适用范围**：支持常规商家命令；排除 `goods.publish`、`goods.draft.{update,submit,delete}`、嵌套 `run`、顶层 `--headed`、子查询内全局标志（`--account`/`--all-accounts`/`--headed`/`--json`/`--timeout`）以及本地/维护命令（`login`、`doctor`、`account.*`、`config.*`、`daemon.*`、`goods.cost.*`）。配合 `--all-accounts` 时仅允许只读计划。

### 鉴权与环境

```bash
pdd login [--qr|--consumer]  # 登录或刷新登录态（默认弹浏览器；--qr 终端扫码）
pdd doctor                   # 环境与登录态自检
```

### 运行配置

```bash
pdd config show|validate --json
pdd config set <key> <value> --json   # 校验后写入 config/config.json 本地覆盖
pdd config unset <key> --json
```

优先级：`config/config.example.json` 基线 → `config/config.json` → 环境变量 → CLI 参数；秘密与测试开关只走环境变量（`.env.example`）。修改由下次命令加载，运行中的 daemon 需重启。

### 订单与推广

```bash
pdd orders list [--page 1] [--size 20] [--since <unix>] [--until <unix>] [--status all|pending_ship|shipped|received|after_sales|refunded] [--goods-id <id>]
pdd orders detail --sn <订单号> [--with-track]
pdd orders stats [--size 50] [--with-regions]   # 本地样本 P50/P95、退款与售后计数；--with-regions 附带省级成团分布
pdd orders after-sales [--days 30|--since <date|unix> [--until <date|unix>]] [--sn <订单号>|--goods-id <id>] [--status all|open|refunded|closed] [--type all|refund|return_refund|exchange|resend|repair] [--with-delivery [--max-track-fetches <n>]]
pdd promo roi [--by plan|sku|channel] [--since YYYY-MM-DD] [--size 50] [--include-inactive]
```

- `orders list` 默认近 7 天全部订单；`pending_ship` / `shipped` / `received` 不含售后中订单，`refunded` 仅返回退款成功订单；支持 `--goods-id <id>` 服务端按商品筛选；更早待发货以 `orders stats` 为准，`--size` 最大 50。
- 订单级售后状态见 `order.after_sales_status`（列表在 `items[]` 内）：`退款成功` / `售后处理中` / `null`，未登记码显示 `未知(<code>)`。
- `orders detail` 有售后标识时附该单售后单列表 `after_sales_cases[]`，加 `--with-track` 时附带正向快递与关联售后逆向轨迹及收货/退货耗时；`orders after-sales` 按申请时间查售后单并汇总退款原因分布，加 `--with-delivery` 时补查正向妥投并计算收货到发起退货耗时。口径见 [订单详情](reports.md#orders-detail) 与 [售后单](reports.md#orders-after-sales)。

### 商品查询与写操作

```bash
pdd goods list [--page 1] [--size 10] [--status onsale|offline] [--goods-id <id>] [--keyword <text>] [--with-skus] [--low-stock [threshold]]
pdd goods segment [--size 50] [--max-pages 10] [--no-promo]
pdd goods traffic [--days 30] [--goods-id <id>]          # 商品流量、推广拆分与今日实时 today
pdd goods profit [--days 30] [--goods-id <id>]           # 净利润（需先录入成本）
pdd goods receipt [--goods-id <id>] [--caliber regular|all]
pdd goods reviews [--days 30] [--goods-id <id>] [--stars 4,5] [--all|--min-length <n>]
pdd goods templates                                      # 运费模板 ID
pdd goods update status --goods-id <id> --status onsale|offline [--confirm]
pdd goods update price  --goods-id <id> --sku-id <id> --price-yuan <元> --single-price-yuan <元> [--market-price-yuan <元>] [--confirm]
pdd goods update stock  --goods-id <id> --quantity <n> [--sku-id <id>] [--confirm]
pdd goods update title  --goods-id <id> --title "<新标题>" [--confirm]
pdd goods update batch  --changes '[{"goods_id":1001,"field":"price_yuan","value":29.9,"sku_id":"456","single_price_yuan":39.9,"market_price_yuan":49.9}]' [--confirm]
pdd goods publish <--url <链接或goods_id>|--source-file <file.json|->> [--cost-template <id>] [--confirm]
pdd goods draft list [--goods-id <id>] [--page 1] [--size 20]
pdd goods draft get --goods-id <id> [--commit-id <id>]
pdd goods draft update --goods-id <id> [--commit-id <id>] [--title "<新标题>"] [--cost-template <id>] [--confirm]
pdd goods draft submit --goods-id <id> [--commit-id <id>] [--confirm]
pdd goods draft delete --goods-id <id> [--commit-id <id>] [--confirm]
```

- `goods draft` 管理已有草稿箱记录（`list` / `get` 支持 `--all-accounts`，`update` / `submit` / `delete` 拒绝 `--all-accounts` 且默认预演、需 `--confirm` 执行；全部写命令已声明 `allowInRun: false`）。`--commit-id` 缺省时经 `goods.draft.list` 按 `--goods-id` 唯一解析（0 条或多条报错）。`submit` 与 `update` 均按 ASCII=1、非 ASCII=2 前置校验标题宽度上限 `60`（超限报 `E_BUSINESS`）。`update --confirm` 完整回写已有画廊（`type: 1` 轮播图 + `type: 2` 详情图）、常规属性与材质比例、`spec_module` 规格属性及 SKU，写入后执行双回查（`commit_detail` + `template/mall`）并返回 `result.verified` 与 `result.sku_count`；含独立 `custom_goods_properties`、未知媒体类型或非空 `file_id` 的草稿会在写前拦截（`draft_custom_properties_unsupported`、`draft_gallery_unsupported`）。`submit` 仅检查商家后台页 URL 登录重定向（`submit:before` / `submit:after`），`--confirm` 发包后遇登录重定向会返回 `submit_request_sent: true` 提示核查后再操作。

- `goods list` 默认省略 `skus`（适合 `--size 50` 扫目录），支持 `--goods-id <id>`（可重复或逗号分隔）与 `--keyword <text>` 服务端筛选，加 `--with-skus` 单次请求展开 `skus[]`，加 `--low-stock` 筛低库存；商品字段与库存口径见 [reports.md](reports.md#goods-list)。
- `goods segment` 与 `diagnose shop` 的 `inventory` 维度均直接读取商品列表的近 30 天销量 `sold_quantity_30d`（不扫描订单）。
- `goods update price` 必传 `--sku-id`（正整数字符串）、`--price-yuan`（拼单价）与 `--single-price-yuan`（单买价，须至少比拼单价高 `1.00` 元）；`--market-price-yuan` 可选，传入时须严格高于单买价。提交后可能需要平台审核生效，审核期间同商品暂不可重复改价；平台返回失败（`fail_goods_num > 0`）时报 `E_BUSINESS` 并透出脱敏原因。
- `goods update batch` 中 `price_yuan` 项须提供 `sku_id`（大整数须加引号写成 JSON 字符串）与 `single_price_yuan`，`market_price_yuan` 可选；同一 `goods_id` 下多条改价 SKU 自动合并为单次请求（同商品重复 `sku_id`、冲突 `market_price_yuan` 或与非改价项穿插在解析期报 `E_USAGE`）。结果按输入顺序返回 `results[]`，平台回执失败数大于 0 时记为失败并继续下一项；部分失败退出 7，全部失败退出 6。
- **线上写操作确认顺序**（每一步完成才进入下一步）：
  1. 与用户核对商品 ID、SKU ID（改价必核对）、元单位价格（拼单价/单买价与可选参考价，最多两位小数）与目标值。
  2. 不带 `--confirm` 预演，确认返回 `dry_run:true`，把预演 `headline` 发给用户。
  3. 用户明确同意后再带 `--confirm` 执行。
  4. 完成标准：`ok:true` 且 `dry_run:false`；`batch` 逐项检查 `results[].ok`。
- `goods publish` 走纯 API-first 链路（页内 `page-api` 直调，不打开商品编辑页）；不带 `--confirm` 创建草稿、带 `--confirm` 提交发布，先用 `pdd goods templates` 查运费模板。`--url` 与 `--source-file` 二选一互斥（`--source-file` 支持按当前工作目录读取 `.json` 文件或传 `-` 从 stdin 管道读取 ≤1 MiB 纯结构化货源 JSON，跳过抓取与缓存）。轮播图上限 `10`、详情图上限 `100`（超限截断并记 `meta.warnings`）；源主图与详情图顺序倒置时写前拦截（`source_media_lists_reversed`）；类目资质失效或店铺未开通类目在建草稿前拦截；保存草稿后校验 `type: 1/2` 画廊、详情装修楼层、常规与 `spec_module` 属性及 SKU 价格/库存，未通过则阻止 `--confirm` 提交；未映射的非必填 `important` 属性跳过并记 warning。源缓存 TTL 与代理配置见 [operations.md](operations.md)「环境、数据与代理」。

### 商品成本

```bash
pdd goods cost set --goods-id 101 --purchase-yuan 8.20 --packaging-yuan 0.50 --courier-yuan 3 [--spec <精确规格>] [--technical-service-yuan 0.2] [--confirm]
pdd goods cost list [--goods-id 101]
pdd goods cost import costs.json [--confirm]
pdd goods cost remove --goods-id 101 [--spec <精确规格>] [--confirm]
```

- 本地 SQLite 读写，按账号 + 店铺 + 商品 + 规格隔离，无需在线登录；拒绝 `--all-accounts`；写操作同样先预演再 `--confirm`。
- 货本按件，包材/快递/技术服务费按单，单位元；运费险由平台逐单报告，无需录入。`--spec` 原文精确匹配，未命中回落默认成本。
- `import` 为 UTF-8 JSON 数组（≤1 MiB / ≤5000 条），含 `insurance_yuan` 时整批拒绝：

```json
[
  { "goods_id": "101", "spec": null, "purchase_yuan": "8.20", "packaging_yuan": "0.50", "courier_yuan": "3.00" },
  { "goods_id": "101", "spec": "红色 / 大号", "purchase_yuan": "9.20", "packaging_yuan": "0.50", "courier_yuan": "3.00", "technical_service_yuan": "0.20" }
]
```

### 经营报表

```bash
pdd diagnose shop [--compare] [--days 7]
pdd diagnose experience [--days 7]
pdd diagnose after-sales [--days 7]
pdd diagnose customer-service [--days 30]
pdd diagnose reviews [--days 30]
pdd diagnose traffic [--days 30]
```

附加区块速览：`orders stats --with-regions` 含省级成团分布 `regions`；`diagnose after-sales` 含数据中心宏观售后 `snapshot`、`trend` 与近 30 日高退款商品 `top_goods`；`diagnose customer-service` 含 `sales` 与 `today`；`diagnose reviews` 含近 30 日 `goods_scores`；`diagnose traffic` 含 `today`。各命令天数范围与口径见 [reports.md](reports.md)。

### 店铺、账号与常驻控制台

```bash
pdd shops list
pdd account list|default|remove --slug <slug> [--confirm]
pdd daemon start|status|stop|restart|run|link [--account <slug>]
```

- `account default` / `remove` 用 `--slug <slug>`，`remove` 带 `--confirm` 才实际删除；新增商家账号直接执行 `pdd login`。
- `daemon` 需显式启动，`daemon link` 生成一次性控制台访问链接，配置与巡航见 [operations.md](operations.md)。

## 登录失效与运维

- **凭证红线**：密码、登录名与验证码只由用户本人在控制台输入，聊天中绝不索要。`daemon link` 返回的一次性凭证链接只原样转给用户本人，不写入文件、日志或其他会话。
- **遇到以下情况先读 [operations.md](operations.md)**：退出码 `3` / `5`；错误码 `E_AUTH_*`、`E_LOCK_TIMEOUT`、`E_MASTER_KEY_*`、`E_SECRET_DECRYPT_FAILED`、`E_PASSWORD_LOGIN_FORM_CHANGED`、`E_DAEMON_NOT_RUNNING`、`E_CHROMIUM_MISSING`；`meta.warnings` 含 `account_action_required` / `daemon_not_running`；命令挂起或疑似风控；配置控制台反代、自动巡航、日志路径、上货代理或 fixture Mock 模式。
