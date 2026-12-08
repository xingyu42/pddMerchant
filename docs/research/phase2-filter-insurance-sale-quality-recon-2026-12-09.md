# 运费险 `orderSnList`、商品列表服务端筛选与数据中心售后质量接口只读实测（2026-12-09）

> 所有调用均为默认商家账号下的只读 `page-api` 探测（串行间隔 ≥ 1.3s，无任何写操作），报告已剔除店铺 ID、商品 ID、商品标题、订单号、图片 URL 及任何 Cookie/Token 信息。

## 1. 消费者体验提升计划运费险 `orderSnList` 过滤（`POST /mms-gateway/rfreight/postpaid/order_insurance_list`）

- **时间跨度必传**：仅传 `orderSnList` 而省略 `createBeginTime` / `createEndTime` 时，服务端返回 `success: false, errorCode: 1, errorMsg: "运费补贴生效时间跨度不能超过一个月"`。因此 `orderSnList` 必须保留 ≤ 30 天的创建时间分段参数。
- **精确命中与空结果**：
  - 29 天全店基线返回 `total: 320`（单页 `pageSize: 100`）；携带 `orderSnList`（2 笔已收费 + 1 笔无收费记录）与同等时间跨度后返回 `total: 2`（`112ms`），命中条目与全店基线金额及收费状态逐项一致。
  - 传入不存在的合成单号（保留时间跨度）返回 `success: true, errorCode: 0, total: 0, orderInsurances: []`。
- **批大小验证**：分别实测 `orderSnList` 长度 `50`（`142ms`）与 `100`（`159ms`），均返回 `success: true, errorCode: 0` 且 100% 精确命中。据此 `goods profit --goods-id` 单品模式下先拉取目标商品订单，订单为空时直接 0 请求短路，否则按每批 100 单查询运费险。

## 2. 商品列表服务端筛选（`POST /vodka/v2/mms/query/display/mall/goodsList`）

- **`goods_id_list`**：
  - 实测支持字符串数组（`186ms`）与数值数组（`178ms`），均返回 `total: 2` 且 2/2 精确命中；传入不存在 ID 返回 `total: 0, goods_list: []`（`88ms`）。
  - 为避免超长商品 ID 的安全整数精度问题，CLI 统一以字符串数组传递 `goods_id_list`。
- **`goods_name`**：
  - 实测传入 3 字标题子串（`227ms`），全店基线 `total: 18` 收缩为 `total: 1`，返回条目标题全部包含目标关键词且与本地页内匹配数一致。

## 3. 数据中心售后质量接口（`/sydney/api/saleQuality/*`）

四个接口经由 `/sycm/goods_quality/detail` 页面观测官方载荷，随后回到 `PDD_HOME` 以 `executePageApiRequest` 无 `crawlerInfo` 纯净载荷复放，全部在 91–110ms 内成功返回明文 JSON（`hasPua: false`）：

| 端点 | 官方纯净载荷 | 返回结构与单位（实测核验） |
| --- | --- | --- |
| `POST /sydney/api/saleQuality/getReadyDate` | `{}` | `result`: `YYYY-MM-DD` 字符串 |
| `POST /sydney/api/saleQuality/querySaleQualityDetailInfo` | `{ queryDate }` | 19 字段对象：`statDate`、`sucRfOrdrCnt1d`（单）、`sucRfOrdrAmt1d`（**元**）、`rfSucRto1m` / `qurfOrdRto1m` / `dsptRfSucRto1m` / `pltInvlOrdrRto1m` / `ssslAvgSucRfProcTime1mPct`（0–1 比例）、`qurfOrdCnt1m` / `dsptRfSucOrdrCnt1m` / `pltInvlOrdrCnt1m`（单）、`avgSucRfProcTime1m` / `avgSlfSucRfProcTime1mMgr` / `avgSlfSucRfProcTime1mMr` / `bestSsslAvgSucRfProcTime1m` / `passSsslAvgSucRfProcTime1m`（**天**，官方页按「X天X时」渲染） |
| `POST /sydney/api/saleQuality/querySaleQualityList` | `{ startDate, endDate }` | 固定返回最近 30 天逐日数组（每项含 `statDate` 与 15 项指标），CLI 按 `--days` 本地裁剪区间并升序排列 |
| `POST /sydney/api/saleQuality/querySaleQualityTopGoodsDetailList` | `{ queryDate }` | 近 30 日高退款商品数组（`goodsId`、`goodsName`、`rfSucOrdrCnt1m`、`rfSucOrdrAmt1m`（元）、`qltySucRfRto1m`、`dsptRfSucOrdrCnt1m`、`dsptRfSucOrdrRto1m`、`pltInvlOrdrCnt1m`、`pltInvlOrdrRto1m`）；适配器层通过白名单剔除 `hdThumbUrl` 与未核验枚举 `goodsStatus` |

## 4. 全量业务 `page-api` 端点从 `PDD_HOME` 直调核验

在全新会话中仅加载 `https://mms.pinduoduo.com/home/`（全程未跳转任何业务子页），按 ≥ 1s 间隔串行实测原指向业务子页的 7 组共 13 个代表接口（`experience.navigatorReadyDate` / `navigatorInfo`、`cs.monthTrend` / `todayUnreply` / `overview`、`reviews.typeAgg` / `goodsScores`、`traffic.readyTime` / `todayFlow` / `goodsTodayOverview`、`goodsPrice.list`、`experiencePlan.orderInsuranceList`、`orders.regionDistribution`）：

- 全部 **13/13** 返回 `status: 200`、`success: true`、`errorCode: 0`、`hasPua: false`（首次初始化后单接口耗时 66–244ms）。
- 据此统一将上述 7 组端点的 `nav.url` 收敛为 `PDD_HOME`，减少单命令冷启加载重子页的资源与无关初始化请求。
