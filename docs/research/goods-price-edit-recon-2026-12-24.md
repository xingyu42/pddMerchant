# 商品改价与批量编辑接口只读核查（2026-12-24）

> 核查方式：复用默认商家账号已保存登录态，在 headless Patchright 中通过 `context.route` 拦截写请求（`blockedRequests: 0`，全程零写入），依次只读访问以下 5 个商家后台页面并抓取 48 个公开前端 JS bundle 进行静态检索。报告不含任何店铺 ID、商品 ID、商品标题、订单号、图片 URL、Cookie 或 Token。
>
> **验证边界**：§1–§5 来自线上前端 JS 源码静态解析；§7 记录了 2026-12-24 在单个已下架无活动测试商品上对 `POST /guide-api/mms/sync/edit/price` 的小范围实盘核验结果。

## 1. 核查页面与核心 bundle

| 请求地址 | 最终页面 | 页面标题 | 关键 chunk |
| --- | --- | --- | --- |
| `https://mms.pinduoduo.com/goods/goods_list` | `/goods/goods_list` | 商品列表 | `goods-list.8f088496.chunk.v20261221210237_358c97a7.js` |
| `https://mms.pinduoduo.com/goods/price_manage/index` | `/goods/goods_list`（重定向） | 商品列表 | 同上 |
| `https://mms.pinduoduo.com/goods/goods_add/index` | `/goods/goods_add/index` | 拼多多 商家后台 | `add.4f9ab641.chunk.v20261221210237_358c97a7.js` |
| `https://mms.pinduoduo.com/kit/goods-price-management` | `/kit/goods-price-management` | 商品价格管理 | `goods-price-management.f03e0e81.chunk.v20261221143649_797151c0.js` |
| `https://mms.pinduoduo.com/goods/batch_change_sku` | `/goods/batch_change_sku` | 拼多多 商家后台 | `batch_sku.156e7a4f.chunk.v20261221210237_358c97a7.js` |
| `https://mms.pinduoduo.com/goods/goods_list/batch_change` | `/goods/goods_list/batch_change` | 批量修改 | `batch.b8e94c7d.chunk.v20261221210237_358c97a7.js` |

注：`goods_list` 与 `goods_add` 的完整静态地址前缀为 `https://mms-static.pddpic.com/goods/static/js/`。侧边栏导航还暴露了 `/kit/goods-price-management`（价格管理）、`/kit/brand-price-change`（品牌权益）、`/kit/price-insurance`（价格保护）、`/kit/goods-price-management?lowPriceFilter=true`（低价预警）等独立入口；`goods-list` 源码另引用了 `/goods/goods_list/batch_change_price`、`/goods/goods_list/low_price_manage`、`/goods/goods_list/batch_edit_record` 等子路由（本次未访问）。

---

## 2. 商品列表「批量改价 / 改库存」：`POST /guide-api/mms/sync/edit/price`

来源：`goods-list.8f088496.chunk.v20261221210237_358c97a7.js`

- **共享提交逻辑**：批量改价与批量改库存弹窗复用同一提交组件，按 `selectType` 切换端点：
  - 改价：`POST /guide-api/mms/sync/edit/price`
  - 改库存：`POST /guide-api/mms/sync/edit/quantity`
- **真实请求体（原生支持多商品 + 多 SKU 单次提交）**：
  - 改价：
    ```json
    {
      "goods_list": [
        {
          "goods_id": 123,
          "market_price": 5990,
          "sku_info_list": [
            { "sku_id": 456, "price": 3990, "multi_price": 2990 }
          ]
        }
      ]
    }
    ```
  - 改库存：`sku_info_list` 元素为 `{ sku_id, quantity }`，不含 `market_price`。
  - 金额字段均为数字型**分**：`price` 取自表单 `normalPrice`（单买价），`multi_price` 取自 `groupPrice`（拼单价），`market_price` 为参考价。
- **真实响应体字段（前端 `RequestModal` 读取）**：
  - `success_goods_num`：成功商品数
  - `fail_goods_num`：失败商品数（真值时状态置为 `"warn"`，否则 `"success"`）
  - `fail_goods_list[]`：`{ goods_id, fail_comment, market_price, sku_info_list: [{ sku_id, price, multi_price, quantity }] }`
- **关联弹窗校验**：提交改价前后，`goods-list` 源码在命中预警时还会调用：
  - `POST /madrid/low_price/confirm_low_price`（`{ token_list: [token], tool_full_channel: "goods_list" }`）
  - `POST /vodka/v2/mms/antiRisk/verify`（`{ riskRouter: "2" }`）

---

## 3. 商品列表「行内改价」：`POST /glide/v2/mms/price/adjust/adjust_in_list`

来源：`goods-list.8f088496.chunk.v20261221210237_358c97a7.js`（对应 [diantoushi-endpoint-catalog-2026-11-12.md](diantoushi-endpoint-catalog-2026-11-12.md) 第 241 行静态收录的 `goods["a"]`）

- **真实请求体（单商品）**：
  ```json
  {
    "goods_id": 123,
    "market_price_in_yuan": "59.90",
    "market_price": 5990,
    "sku_prices": [
      {
        "sku_id": 456,
        "multi_price_in_yuan": "29.90",
        "single_price_in_yuan": "39.90",
        "multi_price": 2990,
        "single_price": 3990
      }
    ],
    "need_delete_goods_commit": true,
    "price_type": "<枚举变量，本轮未回溯赋值点>"
  }
  ```
- **响应读取**：前端读取 `goods_commit_id`（走草稿 commit 链路），随后按条件查询 `/tianmenmms/slave/activity/goods_list_guidance_activity` 做后续引导。
- **前端校验规则**：
  - `groupPrice`（拼单价）与 `singlePrice`（单买价）均须 `> 0` 且 `≤ 10000000`；
  - 拼单价须比单买价低至少 1 元（`Number(groupPrice) <= Number(singlePrice) - 100`）；
  - 参考价 `market_price` 须大于最高单买价（前端在批量调整时会自动抬高至 `maxSingle + 100`）。

---

## 4. 商品编辑/发布页「Excel批量编辑规格」

来源：`add.4f9ab641.chunk.v20261221210237_358c97a7.js`

该弹窗位于商品编辑/发布页「价格及库存」区块，走一对独立文件接口，**仅生成模板与解析上传文件，结果回填当前页面表格**：

| 步骤 | 接口 | 行为与限制 |
| --- | --- | --- |
| 导出当前规格 | `POST /glide/mms/goodsCommit/action/downloadExcel` | 请求体含 `file_name: "规格批量编辑"`、`column_name_list`、`content`、`header_text_bold: true`、`header_text_color: true`、`merge_region_list`、`support_wrap_line: true`；响应读取 `url` 触发下载 |
| 上传解析 | `POST /glide/mms/goodsCommit/action/uploadExcel` | `FormData` 上传 `file`（`dataType: "file"`），限制 `.xls` / `.xlsx`、≤ 3MB、≤ 500 行；响应 `data` 经前端校验后回填 `tableList`（库存、拼单价、单买价、规格编码、启停状态及服务字段）并重算 `market_price` |

页内「批量设置」与「全屏编辑」同样操作当前编辑页表单；最终持久化统一走发布/编辑链路（`POST /glide/mms/goodsCommit/action/edit` 与 `POST /glide/v2/mms/edit/commit/submit`，见 [goods-publish-api-recon.md](../goods-publish-api-recon.md)）。

---

## 5. 其他独立批量改价 / 改 SKU 通道

| 入口 / 路由 | 接口 | 请求 / 响应要点（源码所见） |
| --- | --- | --- |
| 商品列表 Excel 导出/导入修改 | 导出 `POST /vodka/v2/mms/query/display/goodsList/excel`<br>导入 `POST /guide-api/mms/excel/upload/submit` | 导出按 `excel_export_type` 区分库存、价格、标题、货号，上限 15000 条；导入传 `{ excel_url }` 创建异步任务，结果见 `/goods/goods_list/batch_edit_record` |
| 批量修改 SKU（`/goods/batch_change_sku`） | `/guide-api/mms/modifySkuByExcel/gray`<br>`/checkExcel` → `/submitExcel`<br>`/queryProgress` → `/queryResult` | `checkExcel` 与 `submitExcel` 均传 `{ excel_url }`；`queryProgress` 返回 `{ current_size, total }`（前端每 3s 轮询）；`queryResult` 返回 `{ result_url, success_count, fail_count, count }` |
| 高价预警改价任务 | `/guide-api/mms/highPriceAlert/{taskList,submit,resultList}` | 专向高价预警任务（前端路径 `/goods/goods_list/batch_change_price`） |
| 滞销/优化商品降价 | `POST /glide/goodsCommit/polishGoods/reducePrice` | 与 `/glide/v2/mms/polish/goods/query_list` 配套 |
| 价格管理红线价（`/kit/goods-price-management`） | `POST /madrid/red_line_price/batch_save` | 请求元素为 `{ goods_id, sku_id, threshold_value, threshold_value_type }`，用于设置红线价比例阈值 |
| 批量修改（`/goods/goods_list/batch_change`） | `/guide-api/mms/inventory/batch_edit/{gray,list,submit}` | 与外部信息/库存字段批量修改配套 |

此外，店透视 `pdd_sycm` 模块静态目录（[diantoushi-endpoint-catalog-2026-11-12.md](diantoushi-endpoint-catalog-2026-11-12.md)）仅收录了 `/glide/v2/mms/price/adjust/adjust_in_list`（无调用点），未包含 `/guide-api/mms/sync/edit/price` 或任何 Excel 批量编辑接口。

---

## 6. 与核查时 CLI 实现的差异、实施状态与待核验项

> **实施状态更新（2026-12-24）**：以下 3 项差异已按 A+A 方案在生产代码中完成修复——`GOODS_UPDATE_PRICE` 改为 `{ goods_id, market_price?, sku_info_list: [{ sku_id: string, price, multi_price }] }` 并接入专用 `normalizePriceWriteResult` 与 `sanitizeFailComment`（`goods.update.stock` 保留原 `normalizeBatchWriteResult`）；`goods update price` 必传 `--sku-id`、`--price-yuan`（拼单）与 `--single-price-yuan`（单买），可选 `--market-price-yuan`，单次失败返回 `E_BUSINESS` / exit 6 并保留 `meta.xhr_count: 1`；`goods update batch` 按 `goods_id` 合并多 SKU 为单次请求并拦截重复/冲突/交错与超安全整数裸数字字面量，输出审核提示与真实 `meta.xhr_count`。契约详见 [command-contracts.md](../../.trellis/spec/commands/command-contracts.md) 与 [endpoint-xhr-contracts.md](../../.trellis/spec/adapter/endpoint-xhr-contracts.md)。以下列表保留核查当时的基线对照。

核查时 CLI 实现（[goods.js](../../src/adapter/endpoints/goods.js)、[batch.js](../../src/commands/goods/update/batch.js)、[goods-write.js](../../src/services/goods-write.js)）均复用 `POST /guide-api/mms/sync/edit/price`：

1. **缺少 `market_price`**：线上弹窗请求体携带商品级 `market_price`（参考价，分），当前 CLI 未传。
2. **`price` 与 `multi_price` 未分离**：线上弹窗中 `price` 为单买价（`normalPrice`）、`multi_price` 为拼单价（`groupPrice`）；当前 CLI 将两者设为同一值。
3. **`sku_id` 缺省与合包方式**：线上弹窗逐 SKU 传递真实 `sku_id` 并按 `goods_list` 数组单请求提交多商品/多 SKU；当前 CLI 省略 `--sku-id` 时传 `null`，且 `goods update batch` 未透传 `sku_id`，底层 `applyBatch` 逐项串行发请求。

后续如需改造 `GOODS_UPDATE_PRICE` 或 `goods update batch`，核心字段与校验规则均已由 §7 确认；尚余未测项为：

- `market_price` 在新单买价超过原参考价时的后端校验；
- `goods_list` 多商品合包响应与部分失败行为；
- 多 SKU 单请求同时变价在无审核锁状态下的实际落库结果。

---

## 7. `POST /guide-api/mms/sync/edit/price` 实盘核验（2026-12-24）

测试对象：单个已下架、无活动、24 个 SKU 价格一致（`market_price: 5090`、拼单价 `4550`、单买价 `4990` 分）的测试商品；均经 `PDD_HOME` 的 `executePageApiRequest`（`page-api`）串行提交，微调幅度仅 `+0.10` 元。

| 用例 | Payload 特征 | HTTP / 外层信封 | `result` 与 `fail_comment` | 结论 |
| --- | --- | --- | --- | --- |
| `p1`（复刻当前 CLI） | 无 `market_price`、`sku_id: null`、`price === multi_price`（`4560`） | `200` / `success: true, errorCode: 0` | `success_goods_num: 0, fail_goods_num: 1`，`"规格不属于该商品.规格Id:null"` | **`sku_id: null` 被后端拒绝** |
| `p2` | 无 `market_price`、真实数字 `sku_id`、`price === multi_price`（`4560`） | `200` / `success: true, errorCode: 0` | `success_goods_num: 0, fail_goods_num: 1`，`"规格单买价格需要比拼单价格高至少一元，请重新设置"` | **后端硬校验单买价 ≥ 拼单价 + 100 分** |
| `p3` | 无 `market_price`、真实数字 `sku_id`、`price: 5000, multi_price: 4560` | `200` / `success: true, errorCode: 0` | `success_goods_num: 1, fail_goods_num: 0, fail_goods_list: []` | **单买价 < 原参考价时可省略 `market_price` 提交成功** |
| `p4`–`p6` 及全量 24 SKU 变更 | 在 `p3` 成功后提交任意带价格变动的 payload（含全量 24 SKU 仅改第 1 个 SKU） | `200` / `success: true, errorCode: 0` | `success_goods_num: 0, fail_goods_num: 1`，`"商品正在编辑或正在审核或审核失败，请单独操作"` | **提交改动后触发审核/编辑锁，期间后续改动均被拒绝** |
| `restore`（两次） | 完整 `market_price` + 全量 24 SKU 原价（`4550 / 4990`，零价格改动） | `200` / `success: true, errorCode: 0` | `success_goods_num: 1, fail_goods_num: 0, fail_goods_list: []`（165ms） | **零改动提交直接短路成功** |
| 过审后复查（`p3` 结果） | 只读 `goodsList` 核对全量 24 SKU | `200` / `success: true, errorCode: 0` | `sku_price: [4990, 5000]`、`sku_group_price: [4550, 4560]`、`market_price: 5090`，仅第 1 个 SKU 变化 | **审核通过后精确生效，部分 SKU 提交保留其余 23 个 SKU 原价** |
| `t_gap_lt_1yuan`（过审后） | 完整 `market_price`、真实数字 `sku_id`、`price: 4600, multi_price: 4560`（差 `0.40` 元） | `200` / `success: true, errorCode: 0` | `success_goods_num: 0, fail_goods_num: 1`，`"规格单买价格需要比拼单价格高至少一元，请重新设置"` | **价差不足 1 元同样被后端同步拒绝** |
| `t_str_sku_restore`（过审后） | 完整 `market_price`、字符串 `sku_id`、恢复原价 `price: 4990, multi_price: 4550` | `200` / `success: true, errorCode: 0` | `success_goods_num: 1, fail_goods_num: 0, fail_goods_list: []` | **兼容字符串 `sku_id`（避免大整数精度损失），已提交恢复原价，待审核生效** |

### 实盘观察要点

- **外层成功码始终为 `0`**：所有业务失败均返回 `HTTP 200, success: true, errorCode: 0`，真正成败位于 `result.success_goods_num`、`result.fail_goods_num` 与 `result.fail_goods_list[].fail_comment`。核查时 `normalizeBatchWriteResult` 未解析 `fail_comment`，直接丢失关键报错原因（现已改用专用 `normalizePriceWriteResult` 与 `sanitizeFailComment` 脱敏透出）。
- **异步审核生效与编辑锁**：`p3` 提交后，商品进入审核锁（约数分钟后过审），期间任何带价格变动的调用均被 `"商品正在编辑或正在审核或审核失败，请单独操作"` 拦截；过审后仅目标 SKU 变价生效，其余 SKU 原价与 `market_price` 保持不变。
- **CLI 必须调整的 3 项（均已实施）**：
  1. 强制传真实 `sku_id`（字符串或数字均被接受，推荐纯数字字符串，拒绝或前置解析 `sku_id: null`）；
  2. 分离拼单价与单买价（满足 `price >= multi_price + 100` 分）；
  3. 解析并透出 `result.success_goods_num` 与 `result.fail_goods_list[].fail_comment`，并在输出文案中提示提交后需经审核生效。

