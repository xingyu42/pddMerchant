# Changelog

## Unreleased

> 0.6.0 之后的对外变更，尚未发版。

### Breaking

- **移除未使用的 `pdd doctor --probe` 选项**：携带 `--probe` 会在参数解析阶段以 `E_USAGE`（退出码 2）失败；直接运行 `pdd doctor` 即可完成诊断。
- **数据库升级到 schema v4**（在 schema v3 商品成本表基础上新增源商品临时缓存表 `goods_publish_source_cache` 与过期索引）：新版首次运行自动升级；回退旧版需恢复升级前一致备份的数据库与配对 `master.key`，请勿手动降低 `user_version`。
- **`goods cost` 去掉手填运费险**：`goods cost set` 不再接受 `--insurance-yuan`（未知选项，退出码 2）；`goods cost list` / `set` / `remove` 输出去掉 `insurance_yuan`；`goods cost import` 的记录含 `insurance_yuan` 时整批以 `E_COST_IMPORT_INVALID` 失败。运费险由 `goods profit` 按平台收费记录自动计算。数据库中已录入的运费险保留但不再读取或输出，无需迁移。
- **`diagnose funnel` 已移除，`diagnose shop` 维度调整为订单 / 库存 / 推广 / 售后**（售后单明细与退款原因分布使用 `orders after-sales`）。
- **CLI 命令整合（51 → 43 个子命令，12 → 10 个顶层分组）**：
  - `pdd init` 与 `pdd account add` 合入 `pdd login`（`account` 保留 `list` / `default` / `remove`）。
  - `pdd diagnose orders` 移除，省级成团地域分布合入 `pdd orders stats --with-regions`。
  - `pdd diagnose promo` 移除，推广 ROI 统一使用 `pdd promo roi`。
  - `pdd diagnose inventory` 移除，全店库存摘要计数（缺货 / 低库存 / 零销量）合入 `pdd goods segment` 的 `summary`，低库存阈值与 `diagnose shop` 的 `inventory` 维度及 `goods list --low-stock` 统一为 `<= 10`。
  - `pdd diagnose after-sales` 独立命令移除，保留在 `pdd diagnose shop` 的 `after_sales` 维度中；逐单售后与原因分布统一使用 `pdd orders after-sales`。
  - `pdd console link` 迁至 `pdd daemon link`，移除顶层 `console` 分组。
  - `pdd shops current` 移除并合入 `pdd shops list`。
  - `pdd goods stock` 移除并合入 `pdd goods list --low-stock [threshold]`（默认阈值 `10`，默认 `--size 50`，支持 `--status onsale|offline`）。

### Added

- **售后单与原因分布**：`orders after-sales` 按申请时间查询售后单，支持近 1–365 天、`--since` / `--until` 精确窗口，以及订单号、商品 ID、状态和类型筛选。按订单号查询且未指定时间时检索全历史。每次最多采集 2000 条并标记截断；结果包含时间窗、筛选回显、明细与原因汇总。原因大类字典不可用时保留明细与汇总并附提示。可选 `--with-delivery [--max-track-fetches <n>]`（上限 1–500，默认 50）按唯一订单号去重实时查询已发货售后单的正向送达时刻，输出 `delivery` 妥投统计与各单 `delivery_to_apply_days`（无本地持久化缓存）。
- **订单详情售后单与物流轨迹**：`orders detail --sn <订单号> [--with-track]` 对 `--sn` 做解析阶段去空白非空校验，自动补充关联售后单和原因，按申请时间倒序输出 `after_sales_cases`，并在摘要中显示最新一条。无售后标识时返回 `[]` 且无额外请求；关联查询失败降级时仍返回订单详情，售后单为 `null` 并附中文提示。加 `--with-track` 时附加 `track` 区块，输出正向快递轨迹、关联售后逆向退货轨迹、脱敏固定模板节点摘要与收货/退货耗时天数；中转仓换单交接节点不提前计入买家收货。

- **商品成本与净利润**：`goods cost set / list / remove / import <file>` 在本地 SQLite 录入成本（按账号、店铺、商品及可选规格隔离，写入需 `--confirm`）；`goods profit [--days 30] [--goods-id <id>]` 按成交时间统计窗口收入、商家成本、毛利、推广花费与净利润。`gross_margin_pct` / `net_margin_pct` 为有符号百分数，可负、可超过 ±100；仅退款不退货及商家共担补贴时利润可能高估。运费险（`insurance_yuan`）取消费者体验提升计划收费记录里平台逐单收取的服务费（收费成功的退款后不扣回，无记录为 0），`goods cost` 不录入运费险；收费记录拉取失败或不完整时运费险、商家成本与利润为 `null`，`summary.data_quality` 新增 `insurance_complete` / `insurance_truncated`。新错误码 `E_COST_IMPORT_INVALID`（退出码 2）。
- **店铺综合体验星级**：`diagnose experience [--days 7]` 输出平台当前星级、行业排名、各指标与下一星级门槛及每日趋势。
- **客服与评价**：`diagnose customer-service [--days 30]` 输出「多多客服-客服数据（人工回复）」区间汇总与逐日趋势；`diagnose reviews [--days 30|60|90|180]` 输出满意/不满意标签、问题分类计数与 1-3 星中差评（正文手机号掩码，昵称、头像、订单信息不输出）。
- **评价明细**：`goods reviews [--days 30] [--goods-id <id>] [--stars 4,5] [--all|--min-length <n>]` 逐条输出评价，窗口 1–365 天，默认全店全部星级，可按单个商品与星级筛选。默认启用 **Substantive Review** 确定性内容过滤：主评或追评剔除平台占位评价、空白、标点/符号/Emoji、纯数字及长度 `>= 2` 的单字重复后仍有有效字母或汉字，或属于 1–3 星中差评即保留，剔除 4–5 星无正文占位、水评与纯图片/视频/标签条目（独立于数据中心官方「有效评价」；`diagnose reviews` 保持不过滤）；`--all` 关闭过滤输出全部采集评价，`--min-length <n>`（`n >= 1` 整数）严格按清洗后主评或追评有效字数 `>= n` 筛选。保留平台过滤前总数 `total`，新增 `fetched_count`、`filtered_out_count` 与 `filter`（`{ mode, min_length }`，其中 `mode` 为 `实质内容` / `最小字数` / `全部`）；条目字段与 `diagnose reviews` 的中差评一致，并回显 `window_days` / `goods_id` / `stars`。最多采集平台可查看的近 2000 条，超出时 `truncated: true` 并附提示；`--days` / `--goods-id` / `--stars` / `--min-length` 取值错误及 `--all` 与 `--min-length` 同时传入均在参数解析阶段以 `E_USAGE`（退出码 2）拒绝。`diagnose reviews` 的中差评采集上限同步由 300 条提高到近 2000 条。
- **客服销售数据**：`diagnose customer-service` 新增 `sales` 区块（口径「多多客服-销售数据」）：询单人数、成团人数、询单转化率、客服销售额的区间汇总与逐日趋势，逐日行另带同类目前 10% 与整体的询单转化率均值。平台只提供 3 天之前的销售数据，区块带自己的 `window`（结束日为今天往前第 3 天，最长 62 天）；headline 增加一行带日期区间的销售概括。销售数据拉取失败时 `sales: null` 并附提示，原有 `summary`、`trend` 照常返回。
- **商品评分**：`diagnose reviews` 新增 `goods_scores` 区块（口径「数据中心-评价数据」，固定近 30 日，在任意 `--days` 下均输出）：按商品列出 `review_count`（近 30 日有效评价数）及描述 / 物流 / 服务三项平均分（保留 2 位小数，评价数为 0 时均分为 `null`）；每页 10 条、最多采集 200 个商品，超出时 `truncated: true` 并附提示；headline 新增「近 30 日有效评价商品 N 个」。商品评分拉取失败时 `goods_scores: null` 并附提示，不影响原有评价数据与退出码。
- **商品预估实收**：`goods receipt [--goods-id <id>] [--page 1] [--size 1-10] [--caliber regular|all]` 按 SKU 原样输出「商品价格管理」页的平台预估实收（券前价 − 商家出资优惠），含单件与多件最低场景及各自的优惠明细，自动补全每个商品的全部 SKU。`--caliber all` 切换到「商家出资所有优惠」口径；`--goods-id` 可重复或逗号分隔，取值错误在参数解析阶段以退出码 2 拒绝。
- **流量与商品明细**：`diagnose traffic [--days 30]` 输出全店逐日访客、浏览、成交及平台同行参考值；`goods traffic [--days 1|7|30] [--goods-id <id>]` 输出全店商品明细，并按商品拆分推广直接 / 间接成交与花费，`non_promo_*` 为总成交减推广直接成交的差值。推广拆分口径尚未经有投放店铺实测。
- **订单收货地区**：`orders list` 每项与 `orders detail` 新增 `province` / `city` / `district`，只取平台返回的省 / 市 / 区名称，缺失为 `null`；街道、邮编、详细地址仍不输出。
- **库存规格明细与规格级告警**：`goods list --low-stock [threshold]`（默认阈值 `10`，默认 `--size 50`，支持 `--status onsale|offline`）每项输出 `skus[]`（`sku_id`、`spec`、`out_sku_sn`、`quantity`、`on_sale`、`low_stock`）与 `low_stock_sku_count`；总库存高于阈值（或缺失）但有在售规格库存不高于阈值的商品也进入告警。`low_stock_count` 仍只计总库存不高于阈值的商品，可能少于 `items` 条数；规格数据缺失时 `skus` 与 `low_stock_sku_count` 为 `null`。
- **订单省级成团地域分布**：`orders stats --with-regions` 新增独立的 `regions` 区块，输出近 7 天按省汇总的成团额、成团单数、成团买家数、客单价与笔单价（口径「数据中心-地域分布（成团订单）」），与远程待发货统计及本地订单样本并列输出。部分省份金额缺失时，摘要仅在金额已知的省份中比较；命中字体混淆或拉取失败时仅 `regions: null` 并附提示。
- **全店今日实时**：`diagnose traffic` 新增 `today` 区块（流量看板实时访客 / 浏览，按小时累计的成交及 `hourly[]`，`snapshot_at` 为抓取时间）；今日数据拉取失败时 `today: null` 并附提示，逐日数据照常返回。
- **商品与客服今日实时**：
  - `goods traffic` 新增 `today` 区块：默认输出全店商品今日实时概况（`queryGoodsPageRT`，解析千分位与百分号字符串，无法解析的非空格式写 `meta.warnings` 而不记显式 `null`）；传入 `--goods-id` 时输出该单商品今日实时汇总与按小时升序 `hourly[]`（`queryGoodsStatDtr`，隔离昨日对照字段）。
  - `diagnose customer-service` 新增 `today` 区块：输出实时 3 分钟人工回复率（显式标注口径「多多客服-实时数据（3 分钟人工回复率）」）、待回复人数、`as_of_hour` 与截至 `snapshot_at` 上海小时的今日按小时咨询序列 `hourly[]`（截除未到达的未来小时）。
  - 以上 `today` 均走可选降级：上游失败时 `today: null` 并附提示，原有历史区间与推广拆分照常返回，退出码保持 0。
- **商品目录基础字段与按需 SKU 展开**：
  - `goods list`（含 `--low-stock` 模式）的商品基础视图新增 9 个目录字段：`out_goods_sn`（商家商品编码）、`origin_price_min_yuan` / `origin_price_max_yuan`（日常拼单价区间）、`sold_quantity` / `sold_quantity_30d`（商品列表口径累计/近 30 天销量）、`fav_count`（收藏数）、`cost_template_id`（运费模板 ID，未绑定归为 `null`）、`created_at` / `updated_at`（北京时间；`0` 或缺失为 `null`）。
  - `goods list` 默认仍省略 `skus` 键，新增 `--with-skus` 选项在同一条请求内按需展开每个商品的 `skus[]`（`sku_id`、`spec`、`out_sku_sn`、`quantity`、`on_sale`，缺失与 `[]` 区分），并在 `headline` 末尾追加 1 行规格统计。
  - `goods list --low-stock` 模式的 `skus[]` 同步透出 `out_sku_sn`。

- **源商品本地缓存迁入 SQLite 并增加 TTL 过期**：源商品临时缓存从独立目录文件迁入 `data/pdd.db` 的 `goods_publish_source_cache` 表，默认缓存有效期 3 天（可通过 `sourceCacheTtlMs` / `PDD_SOURCE_CACHE_TTL_MS` 配置正整数毫秒，默认 `259200000`）；SQLite `version` 列保留作内部缓存失效版本，`payload_json` 直接存归一化后的纯结构化货源对象；读取时自动删除已过期记录并触发重新抓取，写入新记录时同步清理全表过期条目，上货草稿保存或 `--confirm` 提交成功后保留缓存直至过期。
- **`goods publish` 纯 API-first 上货链路**：草稿创建、动态属性收敛、SKU 规格 ID 解析、图片直传、详情装修、停用尺码表记录与草稿读回全部改为页内签名 `page-api` 直调，移除旧商品编辑页 DOM 填表与截图式上传路径。
- **`goods publish --source-file -` 支持从 stdin 管道读取**：`--source-file` 除本地 `.json` 外可用 `-` 从 stdin 读取不超过 1 MiB 的 UTF-8 结构化货源 JSON（容忍 BOM、支持取消/超时），仍跳过消费者抓取、缓存与浏览器副作用。
- **商品属性 `control_type=18`（材质成分）统一编解码**：支持显式百分比（十分位整数合计 `1000`）或全部省略，写前校验与保存后回查使用同一处理器。
- **`goods publish` 结构化货源导入**：`goods publish` 新增 `--source-file <file.json>` 与 `--url <url>` 互斥且二选一必填（冲突或同缺在解析阶段以 `E_USAGE` 退出码 2 失败）。`--source-file` 按当前工作目录读取 UTF-8 `.json`（不超过 `1 MiB`，顶层为纯结构化货源对象），在 `prepare_source` 阶段早于运费模板查询与草稿创建完成写安全校验（读写失败返回 `E_SOURCE_FILE_IO`，格式或字段缺失返回 `E_SOURCE_FILE_INVALID`，退出码均为 2），全程跳过消费者账号解析、软封冷却、代理配置与租约、消费端浏览器与临时源缓存读写删。
- **`pdd run` 单进程多查询执行计划**：新增 `pdd run <command...> [--concurrency <1..4>]` 与 `pdd run --plan <file|-> [--concurrency <1..4>]`（支持 1–50 条查询、UTF-8 JSON 数组或 `{ concurrency?, queries }`、子查询级 `--mall <id>` 与自定义 `id`）。在单个 `MerchantSession` 内共享 1 次浏览器冷启、1 次前置认证预检与 1 个 `EndpointClient` 限流器，普通只读查询按默认 3 路（上限 4 路）有界并发（纯 `mms` `page-api` 读命令共享会话主标签页并发，跨源推广读命令 `promo.roi`、`goods.profit`、`goods.traffic` 使用独立标签页），复合多标签读（`diagnose.shop`、`goods.segment`）、`shops.list`、写命令（`goods.update.*`）及跨店 `--mall` 切换（含后续恢复默认店）经独占串行屏障隔离；支持 `--all-accounts` 与部分失败退出码 `7`（`E_PARTIAL`）保留成功子查询数据；非法计划、排除命令、`--headed` 与 `--all-accounts` 写计划均在鉴权前以 `E_USAGE`（退出码 2，`xhr_count: 0`）拦截，顶层 `--mall` 记 `unused_flag_mall` 告警。

### Changed

- **`goods publish` 重要属性未映射改为非阻断**：商品属性模板中 `is_important === true` 的属性未映射时，不再抛出 `important_property_unmapped`；与可选属性一样跳过、计入 `property_mapping.skipped_count` 并产生 `property_mapping_partial` 告警，必填属性的未映射阻断保持不变。
- **商品上下架、推广分时报表与店铺上下文迁移至直接 API**：`goods update status` 改为页内签名 `page-api` 调用 `/vodka/v2/mms/pc/onSale` / `offSale`；推广分时报表 `promo.hourlyReport` 改走 `yingxiao-api` 直调 `/mms-gateway/poseidon/api/report/queryHourlyRangeReport`（复用同源会话的 `Anti-Content` 签名，无需额外页面抓包）；店铺上下文读取改用 `page-api` 直查 `userinfo` / `mallInfo`（主接口未返回有效店铺数据且页内客户端仍可用时，尝试备用接口），店铺切换在单店会话下直接以 `E_MALL_SWITCH_NO_UI` 拒绝并提示改用账号级切换。
- **全链路性能优化（`page-api` 迁移、共享热页、服务并行化与 CLI 懒加载）**：
  - 将 5 个高频只读端点迁移至签名 `page-api`：`goods.list`、`goods.adStrategy`、`cs.monthTrend`、`cs.monthSalesTrend`、`goods.publish.cost_template_list`，免除重型 SPA 整页跳转与页签点击。
  - 加固传输层：`page-api-client` 在 `window` 上以非枚举 Symbol 缓存已发现的 MMS 请求客户端（传输错误时自动失效重探）并采用 `[25, 50, 100, 200] ms` 步进探测；`endpoint-attempt` 为 `skipIfSameOrigin` 增加同源导航单飞合并，并在无 `trigger` 的自动加载 XHR 端点上跳过阻塞式 `readyEl` 等待；`rate-limiter` 支持 `AbortSignal` 排队取消。
  - 会话与服务内并行化：`pdd run` 默认并发提升至 `3` 且纯 `mms` 读命令共享 `PDD_HOME` 主标签页；`diagnose.shop`、`goods.segment`、`goods.profit`、`goods.traffic` 仅对跨源 `yingxiao` 推广抓包租借独立页并与 `mms` 请求重叠；`diagnose traffic`、`diagnose customer-service`、`diagnose reviews`、`diagnose experience` 与 `orders after-sales` 消除内部串行请求瀑布。
  - `src/commands/registry/*.js` 与 `bin/pdd.js` 改为按需动态 `import()` 懒加载命令处理器与运行时装配，避免冷启动及 `pdd run` 预加载未使用的命令模块。

- **`MerchantSession` 会话深模块、单命令冷启瘦身与只读租约等待预算**：将单条联网商家命令与 `pdd run` 统一收敛至 `MerchantSession`（ADR 0009，仍无后台常驻进程）：确定性失效（`bound_mall_id` 冲突、`known_rejected`、三处固定认证 URL 任一缺 `PASS_ID` 且不满足自动重登）零冷启快失败；健康态下前置协议预检（`scope: 'shop_read'`，并发核验店铺身份与可读性）与 Chromium 启动并行；未传 `--mall` 时由权威身份直构 `mallCtx` 并跳过首页跳转与 DOM 盲探（同店 `--mall` 直接短路）；命令结束仅在三处固定认证 URL 作用域 Cookie 发生实质变更（含 `expires` 偏移 `>= 3600s`、会话/持久互转或未绑定首绑）时才执行快照复核与 CAS 写库。同时修复账号租约等待预算使其尊重调用方非零上限，只读命令/只读计划等待上限提升至 60 秒（随 `--timeout` 剩余预算伸缩），写命令保持 15 秒上限，`pdd doctor` 与巡检边界不变。

### Fixed

- 修复 `goods update batch` 忽略平台回执中的价格或库存修改失败数、误报全部成功的问题。`pdd run` 也会收到正确的部分失败或全部失败退出码。

- **订单详情售后状态**：平台仅在 `after_sales_status_code` 提供数字码时，按该码映射订单级售后状态；订单列表、统计、诊断和商品净利润口径保持不变。
- **`diagnose reviews` 标签聚合**：店铺没有不满意标签时平台返回 `negativeKeywordList: null`，原实现把整段标签判为拉取失败（`keyword_tags: null` 并附提示）。现读取为空列表，满意标签照常输出，`keyword_tags.negative` 为 `[]`。
- **`diagnose reviews` headline**：各问题类型负面数全为 0 时不再输出「问题类型负面最多：…」；中差评列表缺失而聚合已取到时，headline 陈述「不满意标签 0 个」「各问题类型负面数均为 0」。
- **顶层帮助分组与数值选项前置校验**：补齐 `pdd --help` 中 `run`、`account`、`config`、`daemon` 命令分组说明；`diagnose shop --days` 与 `goods update status/price/stock/title` 参数统一收口至 `integerArg` / `goodsIdArg` 与 `preserveParseErrorCommand`，非法输入在解析阶段直接返回 `E_USAGE`（退出码 `2`、`xhr_count: 0`）。
- **goods profit 未登记售后码**：售后码 6、31 等未登记的非空码按售后处理中计算（与 `orders` 统计一致），不再让所属商品和全店的收入、利润变成 null。

- **`goods profit` 统计窗口改按成交时间**：订单列表不返回成团时间 `group_time`，原实现在真实账号上采集到 0 单、`orders_complete: false`、利润全部为 `null`。现按订单列表的成交时间 `confirm_time`（等于支付时间，与平台数据中心「成交」口径一致）划定窗口；成团时间通常晚于成交 0–30 分钟，窗口边界附近的订单归属日可能随之变化。未付款取消的订单没有成交时间，不计入任何窗口，也不再标记采集不完整。

---

## V0.6 Migration Notes

> V0.5 → V0.6 的对外变更清单。升级到 `0.6.0` 后数据库自动升级到 schema v2，无需重新登录。

### Breaking

- **数据库升级到 schema v2**（新增控制台链接与会话表）：新版首次运行自动升级，旧版本程序会拒绝打开升级后的数据库；如需回退旧版本，请删除数据库后重新登录。

### Added

- **商家账号密码自动重登**：账号保存了密码时，普通命令发现商家登录态失效会在同一条命令内用账密重登一次，成功后命令继续完成；重登耗时不计入 `--timeout`，单次最长 90 秒。重登从账号已保存的设备状态（去掉会话 Cookie）开始，保留设备信任。密码只能在 daemon 控制台录入，CLI 没有任何密码入参。
- **遇到验证一律转人工**：短信、滑块、点选、风控确认或无法识别的页面返回 `E_AUTH_HUMAN_REQUIRED`（退出码 3），并暂停该账号的自动重登，直到用户完成登录。
- **熔断**：密码错误或账号被锁返回 `E_AUTH_RELOGIN_BLOCKED`（退出码 3），之后不再尝试，直到用户重设密码或解除熔断；也可随时 `pdd login --qr` 扫码登录。
- **限频**：同一账号两次尝试至少间隔 30 分钟，可用配置 `passwordReloginMinIntervalMs` / 环境变量 `PDD_PASSWORD_RELOGIN_MIN_INTERVAL_MS` 调整；窗口内返回的错误附 `detail.relogin = 'throttled'` 与 `next_attempt_at`。
- **并发复用**：多个进程同时发现同一账号失效时只登录一次，其余进程等待并复用新的登录态。
- **待办提醒**：需要认证的命令会在 `meta.warnings` 中附 `{ code: 'account_action_required', account, reason }`，提示该账号有待用户处理的事项（成功与失败均会附带）。
- **输出字段**：`account list` 每项新增 `has_password`、`password_relogin_status`；`doctor` 新增 `password_relogin = { has_password, status }`，`accounts[]` 每项新增 `has_password`、`password_relogin_status`。状态为中文，例如 `可用`、`等待人工：短信验证`、`已熔断：密码错误`。`doctor` 与 `account list` 不触发重登。
- **新错误码**（均为退出码 3）：`E_AUTH_HUMAN_REQUIRED`、`E_AUTH_RELOGIN_BLOCKED`、`E_AUTH_RELOGIN_FAILED`；`E_PASSWORD_LOGIN_FORM_CHANGED` 文案改为中文。
- **`pdd daemon start / stop / status / run`**：显式启动的常驻进程（自行后台化，无开机自启），SQLite 心跳租约保证单实例（30 秒心跳、90 秒过期）；`stop` 先发停止请求，15 秒未退出再强杀本机进程。日志写 `log/daemon/YYYY-MM-DD.log`。
- **网页控制台**：`pdd console link [--account <slug>]` 生成 10 分钟一次性链接，打开后兑换为 8 小时会话。可录入/清除密码（只写不回显）、解除熔断、开始重登并在浏览器画面中完成短信/滑块等验证（接管最长 10 分钟，连续 2 次超时熔断）、改用扫码登录。默认只监听 `127.0.0.1:47821`。
- **配置**：`consoleHost`、`consolePort`、`consolePublicUrl`、`patrolEnabled`（默认 `false`）、`patrolIntervalMs`（默认 30 分钟），对应 `PDD_CONSOLE_*` / `PDD_PATROL_*` 环境变量。
- **可选巡航**：开启后逐账号直接请求 `checkLogin` 检查登录态，不启动浏览器；判定失效（或缺少登录凭据）时才启动浏览器，按熔断与限频规则自动重登；网络等原因无法判定时只记录检查结果，不重登。
- **warning `daemon_not_running`**：账号有待处理事项而 daemon 未运行时附加；新错误码 `E_DAEMON_NOT_RUNNING`、`E_DAEMON_START_TIMEOUT`、`E_DAEMON_STOP_TIMEOUT`、`E_CONSOLE_PORT_IN_USE`。

### Changed

- **脱敏**：`password`、`credential(s)`、`login_name` / `loginName`、`masterPassword`、`master_key`、`password_sealed` 在日志与调试输出中固定为 `[REDACTED]`，不再输出可被枚举的指纹。
- 人工登录成功会清零"接管超时"连续计数。

### Removed

- 无调用方的 `E_AUTH_CHALLENGE_REQUIRED`（`authChallengeRequired`）。

---

## V0.5 Migration Notes

> V0.4 → V0.5 的对外变更清单。升级到 `0.5.0` 后，请重新登录每个商家和消费者账号。

### Breaking

- **账号和登录态统一存入 SQLite**：默认数据库为 `data/pdd.db`，可用 `PDD_DB_PATH` 覆盖。自动生成的主密钥默认位于 `data/master.key`，始终与数据库同目录；两者均为敏感文件，勿提交，并须一起备份、恢复。
- **旧数据保留原样**：旧 JSON 注册表和 auth-state 文件均不迁移、不删除；`doctor` 检测到时提示“检测到旧版数据，已不再使用，可手动删除”，输出不含旧文件路径或内容。
- **以下 8 个环境变量已删除**：`PDD_AUTH_STATE_PATH`、`PDD_CONSUMER_AUTH_STATE_PATH`、`PDD_ACCOUNTS_DIR`、`PDD_CONSUMER_ACCOUNTS_DIR`、`PDD_ACCOUNT_REGISTRY_PATH`、`PDD_CONSUMER_ACCOUNT_REGISTRY_PATH`、`PDD_ALLOW_INSECURE_AUTH_STATE`、`PDD_MASTER_PASSWORD`。存储位置统一由 `PDD_DB_PATH` 指定。
- **`account remove --remove-files` 已移除**：携带此选项现为 unknown option；删除账号始终级联删除该账号的登录态及关联数据。`account remove` 的 data 不再包含 `files_removed` 字段。
- **登录期间可以删除或切换默认账号**：`account remove` / `account default` 不再等待进行中的登录；账号在登录过程中被删除时，登录最终提交返回 `E_AUTH_STATE_CONFLICT`，账号不会被重新创建，重新执行登录即可。
- **消费者账号 slug 按 uid 保持稳定**：昵称变化只更新显示名，slug 不再随之改变。
- **`authStatePath` 配置字段退役**：旧本地配置中的该字段会被忽略，`config set authStatePath` 返回未知字段错误。
- **账号视图字段调整**：删除 `has_credential` / `last_refresh_at`，消费这些字段的脚本需同步调整。
- **要求 Node.js >= 24**：低版本启动时 stdout 输出一行 `E_USAGE` envelope，退出码为 `2`，并提示升级。

### 升级方式

使用 Node.js >= 24，逐个执行 `pdd login` 登录商家账号、`pdd login --consumer` 登录消费者账号，再运行 `pdd doctor` 自检。旧数据确认无需保留后可手动清理；备份时同时保留数据库与同目录的主密钥。

---

## V0.4 Migration Notes

> V0.3 → V0.4 的对外变更清单。若你在 V0.3 下写了自动化脚本，请按此节核对兼容性。

### Breaking：`--raw` 移除

- **全局选项 `--raw` 已删除**（V0.3 已标记 deprecated）：任何携带 `--raw` 的调用现为 unknown option，stdout 输出 `E_USAGE` envelope 并 exit 2。
- **替代通道**：调试需要原始 XHR 载荷时设 `PDD_DEBUG_RAW=1`，剥离前的 raw 值经脱敏后以单行 JSONL 写 stderr（单值 >64KiB 截断并标记 `truncated`）；stdout envelope 与退出码不受影响。

### Breaking：`raw` 成为 envelope data 保留键

- envelope `data` 下**任意深度**键名严格等于 `raw` 的属性会被递归剥离（含数组内对象）；批量模式逐账号 data 同样适用。
- **失败面同步剥离**：`error` 子树（含 `error.detail.raw`）同样在 envelope 边界剥离——失败响应的原始报文不再随 `--json` stdout 输出，调试同样走 `PDD_DEBUG_RAW=1`（stderr JSONL 中以 `error.` 路径前缀标记）。
- 业务字段名不受影响（`rawValue`、`raw_url` 等不剥离）。依赖 `data.*.raw` / `error.detail.raw` 的消费脚本请迁移至 `PDD_DEBUG_RAW` stderr 通道。

### 新增（additive）

- **REDACT_KEYS 新增收件人 PII 别名**：`receiver_phone`、`receiverPhone`、`receiver_address`、`receiverAddress`、`Cookie` 加入脱敏键集——订单详情类载荷的收件人手机号/详细地址在所有输出面（json/human/debug/日志）以 `fp:` 指纹呈现；省市区等粗粒度地理字段保持可见。

- **batch 冷却归因 warning**：批量执行中某账号触发 rate-limit 冷却后（冷却在进程内按 endpoint 维度共享），后续账号命中**同一 endpoint** 的已激活冷却时，batch envelope 顶层 `meta.warnings` 追加 `cooldown_inherited_from:<slug>`（按字串去重；`<slug>` 为该 endpoint 最近一次触发冷却的账号，来源 endpoint 不明时退化为全局归因）。`data.accounts` 形状与 exit code 语义不变。
- **human 输出脱敏展示副本**：human 模式全部渲染路径（table / 自定义 renderer / 错误提示 / batch 渲染）以脱敏副本展示，敏感字段不再明文出现；`--json` 输出不变。
- **IP 软封退避 + 持久长冷却**：选品抓取（`goods publish` Phase A）以**价格脱敏**（DOM `isPriceMasked`：价格 null/0/非法占位如"¥7.??"）作为 IP/会话软封信号；连续软封达 `PDD_SCRAPE_SOFTBLOCK_THRESHOLD`（默认 2）后进入持久冷却（`PDD_SCRAPE_SOFTBLOCK_COOLDOWN_MS`，默认 2h，落盘 `data/scrape-cooldown.json` 跨 CLI 调用生效），冷却期内抓取在发请求前短路退避（`E_RATE_LIMIT`，`detail.reason='ip_soft_block'`），避免反复重试持续烧 IP。纯 `_maskHint`（价格仍可解析）视为单品门控不计冷却。（不依赖 SSR 字段：登录态 `window.rawData` 有值，但其 `goods.enableSkuMask` 在正常商品上亦恒为 true，非软封判据。）纯防御退避，不绕过风控。

### 内部重构（无契约影响）

- `bin/pdd.js` 注册拆分至 `src/commands/registry/`（全部 help 输出与拆分前逐字节一致）；`_runner.js`、`mock-dispatcher.js` 改为 facade + 拆分模块；diagnose 渲染下沉 `src/commands/diagnose/_render.js`。envelope schema 与 8 个 exit code 不变。

### 勘误（docs）

- **auth-state 当前默认路径**：无注册表时，商家和消费者分别使用 `data/merchant/stores/default/auth-state.json` 与 `data/consumer/accounts/default/auth-state.json`；注册身份后使用各自 registry 记录的 `<slug>/auth-state.json`。slug 由显示名生成并处理冲突，不等同于原始店铺名、昵称或手机号；显式路径环境变量覆盖语义不变。旧根级登录态不再自动迁移。

---

## V0.3 Migration Notes

> V0.2 → V0.3 的对外变更清单。若你在 V0.2 下写了自动化脚本，请按此节核对兼容性。

### Envelope 变更（向前兼容）

- **`meta.exit_code` 新增字段**：每个 envelope 的 `meta` 现在都带 `exit_code: number`，直接对应 `process.exitCode`。既有基于 `error.code` 的消费者无需修改。
- **Commander 解析错误现输出 envelope**：未知子命令 / 缺少参数等 Commander 错误现在会在 stdout 输出 `{ ok: false, error: { code: "E_USAGE" } }` envelope（之前 stdout 为空）。
- **QR 登录 `--json` 模式输出 2 行 JSON**：`pdd init --qr --json` 成功路径输出 `init.qr_pending` + `init` 两行，超时路径输出 `init.qr_pending` + `E_AUTH_TIMEOUT` 两行。
- **`--json` 模式下 stderr 纯错误信息**：error hint 行从 stdout 移到 stderr。

### Logger / 日志变更

- **pino 日志默认写入 stderr**：之前 pino 默认混入 stdout，破坏 `--json` 单行纯净性。脚本若依赖 `pdd orders list 2>/dev/null` 丢弃 stderr 的行为不变。
- **`PDD_LOG_DESTINATION`**：接受绝对路径或项目相对路径。`stdout` / `stderr` / `-` 字面量会触发 `E_USAGE`。

### Auth-state 变更

- **默认路径迁移**：auth-state.json 默认位置从项目 `data/auth-state.json` 移至 OS 用户目录（POSIX: `~/.pdd-cli/auth-state.json`，Windows: `%APPDATA%/pdd-cli/auth-state.json`）。首次运行时自动从旧路径拷贝。`PDD_AUTH_STATE_PATH` 环境变量覆盖仍有效。

### 其他

- `REDACT_KEYS` 新增 `goods_image`、`phone`、`addr`、`receiver_name`。
- `parseMallId` 严格校验（1-15 位数字），`PDD_MALL_ID_STRICT_PARSE=0` 可放宽至 64 字符。
- `--raw` 标记为 deprecated（仍可使用，V0.4 移除）。

---

## V0.2 Migration Notes

> V0.1 → V0.2 的对外变更清单。若你在 V0 / V0.1 下写了自动化脚本，请按此节核对兼容性。

### 已移除的命令

| 命令 | V0 / V0.1 行为 | V0.2 行为 |
|------|----------------|-----------|
| `pdd promo ddk` | 占位：返 `error.code='E_DDK_UNAVAILABLE'` + exit 1 | **子命令不存在**；commander 抛 unknown subcommand，exit 2 (USAGE) |

### 已消失的 error.code

| Code | 之前场景 | V0.2 行为 |
|------|----------|-----------|
| `E_DDK_UNAVAILABLE` | `pdd promo ddk` 调用 | 不再出现在任何 envelope 中 |

### 迁移建议

- 依赖 `pdd promo ddk` 占位行为的 Agent 脚本：彻底移除对该子命令的调用；多多进宝能力在产品 scope 外。
- 依赖 `error.code === 'E_DDK_UNAVAILABLE'` 字符串匹配的消费者：移除相关分支。
- 依赖 exit code 1 的 retry 策略：若触发 `pdd promo ddk` 现为 exit 2（参数错误），建议在脚本侧按 unknown command 处理。

---

## V0.1 Migration Notes

> V0 → V0.1 的对外变更清单。若你在 V0 下写了自动化脚本，请按此节核对兼容性。

### 已消失的 warnings 字串

V0 的以下 `meta.warnings` 字串在 V0.1 **不再出现**，依赖它的 grep 需更新：

| 命令 | V0 warning 字串 | V0.1 行为 |
|------|----------------|-----------|
| `orders detail` | `V0: ORDER_DETAIL 接口未实现，使用 ORDER_LIST 过滤兜底` | 接入真实 `/mangkhut/mms/orderDetail`，返回完整字段 |
| `diagnose funnel` | `diagnose funnel partial: ...` 静态提示 | 改为订单履约漏斗，基于真实 orders 数据打分 |

### 新增 error.code

| Code | 触发场景 | Exit |
|------|----------|------|
| `E_NOT_FOUND` | `orders detail --sn <未知订单号>` | 6 |
| `E_RATE_LIMIT` | HTTP 429 重试耗尽 / 业务码 54001 | 4 |

### 新增 data.* 字段（`diagnose inventory`）

| 字段 | 类型 | 含义 |
|------|------|------|
| `detail.stale_count` | `number \| null` | 过去 30 天 0 销库存件数；`null` 表示 truncated/ratelimited/缺数据 |
| `detail.stale_sample` | `array \| null` | 前 10 条滞销 SKU 样本 |
| `detail.ambiguous_groups` | `array` | 重名组（仅在 goods_name fallback 路径触发） |
| `detail.truncated` | `boolean` | 30 天订单量超出 500 扫描上限 |
| `detail.matched_by` | `'goods_id' \| 'goods_name' \| 'mixed' \| null` | stale 匹配策略；`mixed` 表示降级（一侧有 id 另一侧无，生产常态） |

### 新增 data.* 字段（`diagnose funnel`）

| 字段 | 类型 | 含义 |
|------|------|------|
| `detail.total_orders` | `number` | 窗口内订单总数 |
| `detail.refund_count` | `number` | 退款单数 |
| `detail.refund_rate` | `number` | 退款率（唯一扣分指标） |
| `detail.fulfillment_rate` | `number` | `1 - refund_rate`，仅展示不扣分 |
| `detail.window_days` | `number \| null` | 统计窗口天数（shop=7，funnel 独立命令=30） |

### 未变更

- **Envelope top-level schema**：`{ ok, command, data, error, meta }` 完全兼容。
- **CLI 参数**：所有 V0 命令/flag 保持不变。
