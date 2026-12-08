# 推广零导航直发、`poseidon` 大分页与订单商品过滤：只读实测（2026-12-09）

> 采样时间：2026-12-09 04:15–04:20（Asia/Shanghai），默认商家账号，经项目 `executeSingle` 正常租约与会话生命周期严格串行执行（请求间隔 ≥ 1.3s），零写操作。
> 脱敏边界：不记录任何店铺 ID、商品 ID、商品名、订单号、Cookie 值、`accessToken`、`Anti-Content` 明文或业务正文，仅记录路径、结构、状态码、计数与耗时。

## 一、`recentOrderList` 下推 `goodsId`

- 基线：近 30 天全店 `POST /mangkhut/mms/recentOrderList`（`orderType: 0, afterSaleType: 0, pageSize: 50`）返回 `totalItemNum: 435`（需翻 9 页）。
- 实测：同时间窗追加 `goodsId: "<商品ID字符串>"`，经 `page-api` 调用返回 HTTP 200、`success: true, errorCode: 0`、耗时 **120ms**、`totalItemNum: 4`、`pageItems.length: 4`，4/4 订单均匹配目标商品。
- 结合 [after-sales-refund-reason-recon-2026-11-22.md](./after-sales-refund-reason-recon-2026-11-22.md) §1.1 已实测的 `afterSaleType: 4`（退款成功筛选），`ORDER_LIST` 现已可安全支持 `--status refunded` 与 `--goods-id <id>` 服务端过滤。

## 二、推广子系统零导航直发与 `poseidon pageSize: 100`

### 2.1 免登换票 + 复用 `mms` 第一方 `Anti-Content`

- `POST mms /janus/api/subSystem/generateAccessToken`（`{ redirectUrl: "https://yingxiao.pinduoduo.com/goods/report/promotion/overView" }`，经现有 `mms` `page-api`）：**139ms**，`200`，返回 `result.accessToken`（长度 150）。
- `POST yingxiao /mms-gateway/user/getToken`（`{ accessToken, subSystemId: 7 }`，经同一 `BrowserContext` 的 `context.request.post`，携带 `Origin` 与 `Referer`）：**179ms**，`200`，`success: true, errorCode: 1000`，向该 `BrowserContext` 写入 `SUB_PASS_ID`、`SUB_SYSTEM_ID`、`windows_app_shop_token_23` 等推广子系统 Cookie，全程零 `yingxiao` 浏览器导航。
- 无 `anti-content` 头与请求体 `crawlerInfo` 直接请求 `poseidon` / `venus` 会返回 `error_code: 54001` 与 `verifyAuthToken`。
- 从已加载的 `mms` 页面 `webpackJsonp` 运行时中动态发现其第一方请求客户端引用的 `Anti-Content` 构造器（无需内嵌第三方 SDK，单次生成 **43ms**，长度 398），同时填入 `anti-content` 请求头和请求体 `crawlerInfo` 后，直发验证结果如下：

| 端点 | 参数要点 | 耗时 | 状态与结果 |
| --- | --- | ---: | --- |
| `POST /mms-gateway/poseidon/api/report/queryEntityReport` | `queryRange: { pageNumber: 1, pageSize: 100 }` | 257ms | HTTP 200、`success: true, errorCode: 1000`；返回 `totalSumReport`、`entityReportList`、`total`，确认服务端接受 `pageSize: 100` |
| `POST /mms-gateway/venus/api/goods/promotion/v3/list`（`scenesMode: 1`） | `filter: { searchKeyV2: "<商品ID>" }` | 109ms | HTTP 200、`success: true, errorCode: 1000`；无投放样本返回 `adInfos: null, totalAdNum: 0` |
| `POST /mms-gateway/venus/api/goods/promotion/v3/list`（`scenesMode: 3`） | 同上 | 109ms | HTTP 200、`success: true, errorCode: 1000`；同样返回 `adInfos: null, totalAdNum: 0` |
| `POST /mms-gateway/poseidon/api/report/queryHourlyRangeReport` | 现有 `PROMO_HOURLY_REPORT.buildPayload` | 87ms | 返回 `success: false`（`System Error`），依赖页面原请求体里合并的附加字段；暂保留原 `fetch` 策略 |

### 2.2 落地结论

1. 新增显式 `yingxiao-api` 传输策略（`src/adapter/yingxiao-api-client.js`），按 `(BrowserContext, mallId)` 单飞缓存免登态并在 `401/403/54001` 时失效重建；`PROMO_ENTITY_REPORT` 与 `GOODS_PROMOTION_LIST` 切至 `yingxiao-api` 且 `nav.url` 统一指向 `PDD_HOME`，`diagnose.shop`、`goods.segment`、`goods.profit`、`goods.traffic` 不再为推广额外开兄弟标签页。
2. `goods-profit-promo.js` 分页大小提升至 `100`（原 `50`）。
3. 实测无投放样本下 `venus` 场景 1 与场景 3 均返回 `adInfos: null, totalAdNum: 0`，缺少有投放多批次样本区分“店铺未开通全店托管”与“当前批 `searchKeyV2` 无命中”，因此保留完整批次双场景查询以避免漏算。
