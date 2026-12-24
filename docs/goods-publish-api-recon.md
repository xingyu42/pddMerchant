# PDD 商品链接上货功能 — 接口侦察报告

> 数据来源：jshook 抓包 mms.pinduoduo.com + mobile.yangkeduo.com (2026-05-13)
> category.chunk.js 静态分析 + 实际表单操作抓包
> 实证修订 (2026-12-13 Phase 0)：通过 `/home/` 页内 `mmsRequestClient` 对全部商家端发布端点做了实测验证，下文已按实测结果修正请求体字段、返回结构与纯 JS 上传链路。
> 实证补充 (2026-12-23 Issue #6)：结合本地消费者抓包样本（样本 A / 样本 B / 样本 C）与商家后台只读核验，补充了轮播/详情源字段差异、`rules/limit/new` 动态上限、轮播上传校验口径及详情回查现象。

---

## 一、端到端上货流程

```
输入: PDD 商品链接 https://mobile.yangkeduo.com/goods.html?goods_id=XXX

Phase A — 解析源商品 (消费者端, 需独立登录态)
  [A1] Playwright 导航消费者页 (需消费者端登录态, 附加 refer_page_name=search_result)
  [A2] 等待 oak/integration/render XHR 完成 → 客户端 JS 解密 → DOM 渲染
  [A3] page.evaluate 提取:
       title, carousel[], price, skuSpecs, properties[], detailImgs[], catID1/2/3

Phase B — 类目解析 (已下线，历史方案归档)
  原第三方 API `GET api.gj.dangxun.com/api/v1/crx/PddCate?last_cate_id={catID3}` 已退休并从运行时移除；
  现统一由下方 [C1] 商家端 `GET /vodka/v2/mms/category/detail` 直接返回 `cat_id_1_name..4_name` 类目路径与资质状态。

Phase C — 商家后台发布 (mms.pinduoduo.com，经 `/home/` 页内签名 `mmsRequestClient` 直调 API)
  [C1] 类目校验  GET  /vodka/v2/mms/category/detail?catId=xxx (含 cat_id_1_name..4_name、资质校验)
                 POST /vodka/v2/mms/categories/isOpenToMall ({ catIdList: [catId] })
  [C2] 建草稿    POST /glide/v2/mms/edit/commit/create_new ({ cat_id, cat_ids, cats }) → {goods_commit_id, goods_id}
  [C3] 查模板    GET  /draco-ms/mms/template/mall?catId=xxx[&goodsCommitId=&goodsId=] → modules + spec_module
                 POST /draco-ms/mms/template/with/property ({ cat_id, goods_type: 1, second_hand: 0, property_list })
  [C4] 查规格    优先复用 spec_module；自定义/新规格值 POST /glide/v2/mms/query/spec/by/name ({ cat_id, parent_id, name }) → spec_id
  [C5] 传图片    POST /galerie/business/get_signature ({ bucket_tag: "mms-material-img" }) → POST https://file.pinduoduo.com/v3/store_image (纯 JS FormData，无需 DOM file input)
  [C6] 匹配属性  源属性 ref_pid / value → 模板 vid 映射 (含 control_type=0/1/18 与 spec_module 项)
  [C7] 编辑草稿  POST /glide/mms/goodsCommit/action/edit (~35 字段精简 payload，必填 *_in_yuan，size_spec_id: null，可省略 validate_message/crawlerInfo)
  [C8] 存详情图  POST /glide/forward/gorse/mms/goods/decoration/commit/save (请求键为 decoration_floor_list，与 action/edit 相互独立)
  [C9] 读回校验  POST /glide/v2/mms/query/commit/detail (须经 mmsRequestClient，返回 galleries/sku；已存属性经 template/mall?goodsCommitId=&goodsId= 读回)
  [C10] 提交/清理 POST /glide/v2/mms/edit/commit/submit；删除草稿 POST /glide/v2/mms/edit/commit/delete ({ goods_commit_id, goods_id })
```

---

## 二、解析源商品 (消费者端 — 需登录态)

**URL**: `https://mobile.yangkeduo.com/goods.html?goods_id={goods_id}`

### 2.0 登录态要求

- **消费者端 (mobile.yangkeduo.com) 需要独立登录态**，与商家后台 (mms.pinduoduo.com) 不同体系
- 未登录时会被 302 重定向到 `login.html`
- 导航 URL 需附加 `refer_page_name=search_result&refer_page_id=10033&refer_page_sn=10033` 参数避免重定向
- 消费者账号与加密登录态统一存入 SQLite（默认 `data/pdd.db`，可用 `PDD_DB_PATH` 覆盖），`goods publish` 按解析后的消费者账号 ID 在内存中解密加载。主密钥位于数据库同目录（默认 `data/master.key`），两者均为敏感文件，勿提交，须一起备份。运行环境要求 Node.js >= 24，认证更新使用账号租约与 revision CAS（修订号匹配才提交）

### 2.0a 可选青果短效代理

源商品抓取可通过环境变量选择青果短效 HTTP 代理：

```text
PDD_SOURCE_PROXY_PROVIDER=qingguo
PDD_QINGGUO_AUTH_KEY=<提取接口 AuthKey>
```

- 代理仅作用于 Phase A 消费者端抓取，不作用于商家后台 Phase C。
- 默认仍是直连；启用后失败关闭，不会偷偷回退直连。
- 每次尝试即时提取一个代理并创建新的消费者 context，最多 3 次。
- 每个 context 只读加载消费者登录态，代理会话仅保留在内存中。
- 验证码、滑块、登录失效、认证或额度错误立即停止，不自动绕过。
- 首版不配置代理节点账号/密码鉴权。
- 普通输出和日志不得包含代理节点或提取接口 AuthKey。

### 2.1 提取方式 (DOM 提取)

`oak/integration/render` XHR 返回加密数据 (`encrypt_status: 3`)。客户端 JS 解密后渲染到 DOM。

catID 从 React fiber 内部状态提取 (`#main` 容器元素的 `__reactFiber`/`__reactContainer` → `.child.memoizedProps`)，其余数据从 DOM 提取。

```javascript
await page.waitForResponse(r => r.url().includes('oak/integration/render'));
await page.waitForSelector('[class*="sku"]', { timeout: 10000 });

const data = await page.evaluate(() => {
  // --- catID: React fiber ---
  const el = document.getElementById('main');
  const fiberKey = Object.keys(el).find(k =>
    k.startsWith('__reactFiber') || k.startsWith('__reactContainer')
  );
  const fiberStr = JSON.stringify(el[fiberKey]?.child?.memoizedProps);
  const get = (key) =>
    fiberStr.match(new RegExp(`"${key}":(\\d+\\.?\\d*|"[^"]*")`))?.[1]?.replace(/"/g, '') || null;

  // --- 其余: DOM ---
  const body = document.body.innerText;
  const detailIdx = body.indexOf('商品详情');

  return {
    goodsID:    get('goodsID'),
    goodsName:  get('goodsName'),
    catID:      get('catID'),
    catID1:     get('catID1'),
    catID2:     get('catID2'),
    catID3:     get('catID3'),
    price:      body.match(/[¥￥]\s*\n?\s*(\d+\.?\d*)/)?.[1],
    carousel:   [...new Set(
                  Array.from(document.querySelectorAll('img[src*="mms-material-img"]'))
                    .map(i => i.src.split('?')[0])
                )],
    skuText:    document.querySelector('[class*="sku"]')?.innerText,
    properties: detailIdx > -1 ? body.substring(detailIdx, detailIdx + 500) : '',
    detailImgs: [...new Set(
                  Array.from(document.querySelectorAll('img[src*="mms-goods-image"]'))
                    .map(i => i.src.split('?')[0])
                )],
  };
});
```

### 2.1a 提取注意事项

| 约束 | 说明 |
|------|------|
| fiber key 前缀不固定 | `__reactFiber$xxx` 或 `__reactContainer$xxx`，需动态匹配 |
| 价格 | fiber 中可能为 `"0"` (脱敏)，优先从 DOM 正则提取 |
| 容器元素 | 固定 `#main`，类名 `container` |

```javascript
// 备用: 单次 page.evaluate 提取全部数据
({
  title:      商品名文本区域,
  carousel:   img[src*="mms-material-img"][naturalWidth>=300] 去重去 query,
  price:      body.innerText.match(/[¥￥]\s*\n?\s*(\d+\.?\d*)/),
  skuSpecs:   div.sku-plus1 innerText → 按"颜色分类"/"尺码"切分,
  detailImgs: img.loaded[src*="mms-material-img"] 去重,
  properties: 商品详情区域 key/value 文本解析,
})
```

### 2.2 实测数据 (商品 918867803697, SSR rawData 提取)

| 数据 | 结果 |
|------|------|
| 标题 | 汪汪队衣服儿童新款夏季短袖T恤卡通男女童百搭宝宝圆领纯棉上衣t |
| 类目 ID | catID1=14966, catID2=14967, catID3=**15000** |
| 类目路径 | 母婴玩具 → 童装/婴儿装/亲子装 → T恤 |
| 轮播图 | topGallery: **多张** (mms-material-img URL) |
| 详情图 | detailGallery: **多张** (含 width/height) |
| 拼团价 | ¥**8.22** |
| 单买价 | ¥**20.9** |
| SKU | **多色×多码** (specs 含 spec_key_id/spec_value_id) |
| 属性 | **16 项** (含 ref_pid: 340/396/321/750/1885/341/351/889/322/1906/1997/342/347) |

### 2.3 关键约束

- 需 PDD 消费者端登录态（与商家后台登录态不同体系）
- 需 Chrome 浏览器（Firefox 返回降级极简页面）
- 导航 URL 需附加 `refer_page_name=search_result` 避免 302 到 login.html
- SSR rawData 在登录态下包含完整数据，无需等 DOM 渲染
- 无登录态时 rawData 被脱敏（轮播图仅 1 张、价格 "0"、SKU 无规格）
- 反复操作会降低信任度导致数据不完整

### 2.4 关键 XHR 端点

| 端点 | 用途 |
|------|------|
| `/proxy/api/api/oak/integration/render` | 动态渲染完整商品数据 (价格/轮播/SKU) |
| `/proxy/api/api/oak/integration/require_extra` | 补充数据 |

### 2.5 源商品抓包媒体字段实证 (2026-12-23, Issue #6)

基于本地抓包原始 JSON 样本（只读复核）确认以下结构差异：

- **`ui.carousel_section.picture_list` 为真实轮播图权威来源**：
  - 样本 A：`picture_list` 含 `5` 张 `1440×1440` 图片（`type: 1`, `gallery_pic: 1`），仅第 1 张与 `goods.hd_url` 相同。
  - 样本 B：`picture_list` 含 `6` 张图片（`5` 张方图 + `1` 张 `1500×2000` `3:4` `type: 13`, `gallery_pic: 1`，含 `live_type: 1` 与 `live_video_url`）。
  - 网关 raw 缓存 v2 仅保留 `ui.carousel_section.picture_list` 内的静态图片标量元数据（`id`、`goods_id`、`url`、`width`、`height`、`type`、`gallery_pic`、`enable_share`），剔除视频字段与其余 `ui` 键。
- **`goods.gallery` `type: 2` 为详情图反向镜像**：三个样本中 `goods.gallery` 的 `type: 2` 列表均与 `goods.decoration` 精确倒序对应（样本 A: `27` 项；样本 B: `7` 项；样本 C: `9` 项），不可在缺失 `ui.carousel_section` 时直接作为轮播图兜底。
- **`goods.decoration` 负 `priority` 占位楼层**：`priority: -1`（常见 `floor_id: 1`）通常为 `hd_url` 占位图；须先按有效负 `priority` 剔除占位再去重（样本 C 的 `hd_url` 同时出现在索引 `0`（`priority: -1`）与索引 `6`（非负 `priority`），先删占位再去重可保留 `8` 张详情图）。

---

## 三、商家后台 API 端点 (mms.pinduoduo.com)

### 3.1 公共请求特征

```
Method:       POST (类目查询为 GET)
Content-Type: application/json
Headers:
  Anti-Content: <动态反爬 token，webpack 生成，每次不同>
  ETag:         <会话 token>
  Cookie:       <登录态>
```

所有商家端接口均须携带 webpack 签名 `Anti-Content` 头 → 必须通过页内 `mmsRequestClient`（`executePageApiRequest` / `strategy: 'page-api'`）发起。直接用未签名原生 `fetch()` 调用（例如 `query/commit/detail`）会返回 `HTTP 200 { success: false, error_code: 2000000, error_msg: "网络繁忙，请不要频繁操作" }`。

### 3.2 类目选择

| 端点 | 方法 | 用途与实测口径 |
|------|------|------|
| `/vodka/v2/mms/cat1List` | GET | 一级类目列表 |
| `/vodka/v2/mms/categories?parentId=xxx` | GET | 子类目列表 |
| `/vodka/v2/mms/search/categories/v2` | GET | 搜索类目 |
| `/vodka/v2/mms/category/detail?catId=xxx` | GET | 类目详情：返回 `cat_id_1..4`、`cat_id_1_name..cat_id_4_name`（三级类目 `cat_id_4: 0`）、`price_range_ratio`、`cat_qualification_detail.inValid` |
| `/vodka/v2/mms/categories/isOpenToMall` | POST | 类目开放检查：请求体须为 `{ catIdList: [catId] }`（驼峰数组），返回 `{ "<catId>": true/false }` |

### 3.3 草稿管理

| 端点 | 方法 | 用途与实测口径 |
|------|------|------|
| `/glide/v2/mms/edit/commit/create_new` | POST | **创建空草稿**：可在 `/home/` 直调，请求 `{ cat_id, cat_ids, cats }` → `{ goods_commit_id, goods_id }` |
| `/glide/mms/goodsCommit/action/edit` | POST | **编辑草稿**：实测约 35 字段精简 payload 即可保存成功；`market_price_in_yuan`、`skus[].multi_price_in_yuan`、`skus[].price_in_yuan` 为必填字符串，`validate_message`/`validate_message_v2`/`crawlerInfo` 可省略。2026-12-24 实盘验收（`1045974221952`）证实：`goods_properties` 中 `spec_module` 项须保留 `parent_spec_id`/`value_unit`/`note`/`group_id`/`img_url`（漏传会被丢弃并在提交时报 `600123`）；`gallery` 须同时保留 `type: 1` 轮播图与 `type: 2` 详情图（仅传 `type: 1` 且后续 `decoration/commit/save` 返回 `result: true` 仍不会补写 `galleries` `type: 2`，提交时报 `100143`） |
| `/glide/v2/mms/edit/commit/update` | POST | 更新草稿 |
| `/glide/v2/mms/edit/commit/submit` | POST | **提交发布**：`{ goods_commit_id, goods_id }`（2026-12-24 实盘验收确认会校验标题宽度 `<= 60`、`spec_module` 已存属性完整性 `600123` 及 `galleries` `type: 2` 数量 `100143`） |
| `/glide/v2/mms/edit/commit/delete` | POST | **删除草稿**：须经 `mmsRequestClient` 同时传 `{ goods_commit_id, goods_id }`（仅传 `goods_commit_id` 返回 500），删除后 `commit_deleted: 1` |
| `/glide/v2/mms/edit/commit/copyGoodsCommitAndSubmit` | POST | 复制发布同款 |
| `/glide/v2/mms/query/commit/list` | POST | **查询草稿列表**：实测请求 `{ check_status: 0, start, length, goods_id? }`（也接受 `goods_id_list`；`goods_commit_id` 会被忽略），返回 `{ result: { total, list: [{ id, goods_id, goods_name, check_status, cat_id, updated_at, ... }] } }`（`id` 即 `goods_commit_id`） |
| `/glide/v2/mms/query/commit/detail` | POST | **查询草稿详情**：须经 `mmsRequestClient`（裸 `fetch` 返回 `2000000`）；返回 `galleries`（旧草稿样本只读核验可见 `type: 1` 与 `type: 2` 镜像成对出现，各 `10` 条且 URL 相同；新建未提交草稿样本仅返回 `5` 条 `type: 1`，均为 `1440×1440`）、`sku`、`size_spec_id` 等，`goods_property_list` 恒为 `null` |
| `/glide/v2/mms/query/goods/can_edit` | POST | 可编辑检查 |

### 3.4 SPU / 属性模板

| 端点 | 方法 | 用途与实测口径 |
|------|------|------|
| `/draco-ms/mms/template/mall?catId=xxx[&goodsCommitId=&goodsId=]` | GET | **属性模板**：含 `modules[].propertys[]` 与 `spec_module`（标准颜色分类/参考分类及 `spec_id`/`vid`/`group`）；携带 `goodsCommitId`/`goodsId` 时额外返回已保存的 `goods_properties[]`（含 `control_type=18` `table_info_vo`），已保存的自定义 `spec_module` 规格值可能同时镜像在 `custom_goods_properties[]` 中，且返回 `vid: 0` 与 `group_vo: {}` |
| `/draco-ms/mms/template/with/property` | POST | **服务端动态属性模板**：请求 `{ cat_id, goods_type: 1, second_hand: 0, property_list: [{ ref_pid, vid, value, p_unit, table_info_dto }] }`，返回重算后的同结构模板（15068/15021 实测可调用返回 200，条件子属性出现仍待含真实依赖的类目验证） |
| `/martell-ms/mms/query/spu/template` | POST | SPU 模板 |
| `/martell-ms/mms/search/spu` | POST | 搜索 SPU |
| `/martell-ms/mms/spu/match` | POST | SPU 匹配 |
| `/martell-ms/mms/spu/cat_control_info` | POST | 类目管控信息 |

### 3.5 规格 / SKU

| 端点 | 方法 | 用途与实测口径 |
|------|------|------|
| `/glide/v2/mms/query/spec/name/list` | POST | 通用规格名目录（`{ cat_id }`）；标准类目维度优先取 `template/mall` 的 `spec_module` |
| `/glide/v2/mms/query/spec/by/name` | POST | 按名称查询/创建规格值：请求体须为 `{ cat_id, parent_id, name }` → 返回数字 `spec_id`（标准值与自定义/新规格值均可解析） |
| `/glide/forward/cabernet/mms/sizespec/query/class/id/cat` | POST | **尺码表类型**：请求 `{ cat_id }` → 返回 `leaf_class_id`（童装套装实测为 `20`）；无尺码表类目返回空 |
| `/glide/forward/cabernet/mms/sizespec/query/meta` | POST | **尺码表元数据**：请求 `{ class_id }` → 返回尺码分组 `groups[]`（如 `{ id: 9, name: "身高" }`）与维度列 `elements[]` |
| `/glide/forward/cabernet/mms/sizespec/action/post` | POST | **创建/停用尺码表记录**：传 `{ content: { meta: { groups: [{ id }], elements: [] }, records: [{ values: { "<groupId>": "<size>" } }], pic_url: "" }, status: 1, class_id }`（`status: 1` 表示停用，无需上传尺码图）→ 返回 `size_spec_id`，连同 `size_parent_spec_id`、`is_size_change_casually: 0` 写入 `action/edit` 即可让商家后台保持停用态 |

### 3.6 图片上传

| 端点 | 方法 | 用途与实测口径 |
|------|------|------|
| `/galerie/business/get_signature` | POST | **纯 JS 直传签名（推荐）**：经 `mmsRequestClient` 传 `{ bucket_tag: "mms-material-img" }` → `{ signature }` |
| `https://file.pinduoduo.com/v3/store_image` | POST | **纯 JS 直传上传（推荐）**：标准 `fetch` + `FormData(upload_sign, image)`（无需 `Anti-Content`），返回 `img.pddpic.com` `url` + `width`/`height`，轮播图/SKU 预览图/详情图通用 |
| `/api/galerie/cos_large_file/upload_init` / `upload_part` / `upload_complete` | POST | >5MB 大文件分片上传（位于 `file.pinduoduo.com`） |
| `/file/upload_init` / `/file/upload_part` / `/file/upload_complete` | POST | 旧版表单分片上传路径（仅 UI 逃生舱兼容监听） |
| `/glide/v2/mms/image/thumbnail` | POST | 获取缩略图 |

### 3.7 详情图 / 装修

| 端点 | 方法 | 用途与实测口径 |
|------|------|------|
| `/glide/forward/gorse/mms/goods/decoration/commit/save` | POST | **保存详情图**：请求键为 `decoration_floor_list`（非 `floor_list`），实测与 `action/edit` 100% 独立 |
| `/glide/forward/gorse/mms/goods/decoration/commit/query/V2` | POST | **查询装修**：请求 `{ goods_commit_id, goods_id }`，返回键为 `floor_list` |
| `/glide/forward/gorse/mms/goods/decoration/preview` | POST | 预览装修 |

### 3.8 校验 / 风控

| 端点 | 方法 | 用途 |
|------|------|------|
| `/glide/v2/mms/edit/commit/pre/risk` | POST | 提交前风控检查 |
| `/glide/v2/mms/query/property/weak_verify` | POST | 属性弱校验 |
| `/glide/v2/mms/query/sensitive_word/check` | POST | 敏感词检查 |
| `/glide/v2/mms/query/rules/limit/new` | POST | **发布规则限制（调研记录，当前 CLI 未接入）**：请求 `{ cat_id, goods_type: 1, goods_id, goods_commit_id, second_hand: 0 }`；响应 `result.detail_gallery_limit` 为布尔值，`false` 对应商家后台编辑器详情图上限 `50` 张 / `35000px`，`true` 对应 `100` 张 / `60000px`（`true` 分支、超过 `50` 张服务端行为及 `is_image_compress` 来源端点均待实测） |

### 3.9 运费 / 物流

| 端点 | 方法 | 用途 |
|------|------|------|
| `/express_inf/cost_template/get_list` | POST | 运费模板列表 |
| `/express_inf/cost_template/get_one` | POST | 单个运费模板 |
| `/glide/v2/mms/query/costtemplate/validate` | POST | 运费模板校验 |

---

## 四、编辑表单结构 (连衣裙类目实抓)

**页面 URL**: `/goods/goods_add/index?type=add&from=category&id={goods_commit_id}&goods_id={goods_id}`

### 4.1 基本信息

| 字段 | 必填 | 类型 | 说明 |
|------|:---:|------|------|
| 商品分类 | ✅ | 自动 | 三级类目 (服饰箱包→女装→连衣裙) |
| 商品轮播图 | ✅ | 图片上传 | 多图，Playwright setInputFiles |
| 商品标题 | ✅ | 文本 | max 60 字符 / 30 汉字 |
| 品牌 | ⚠️ | 下拉 | vid + value 匹配 |
| 面料/风格/款式/裙长/袖长/领型/年龄/时节 | ⚠️ | 下拉 | 各 vid + value 匹配，随类目变化 |

### 4.2 多媒体

| 字段 | 必填 | 说明 |
|------|:---:|------|
| 商品视频 | | 可选 |
| 商品详情 | | 详情图编辑器 (decoration floor_list) |

### 4.3 商品规格 (SKU)

| 字段 | 说明 |
|------|------|
| 规格类型 | 通用 / 中国码 / 欧码 |
| SKU 列表 | 颜色×尺码矩阵，每 SKU 设价格+库存+SKU图 |

---

## 五、核心 Payload 结构

### 5.1 `goodsCommit/action/edit` — 保存草稿 (实测验证精简 ~35 字段结构)

```json
{
  "goods_id": 1042058493807,
  "goods_commit_id": "208700604622",
  "check_status": 0,
  "goods_name": "测试商品标题",
  "goods_desc": "测试商品标题",
  "cat_id": 15068,
  "cat_ids": [14966, 14994, 15068, 0],
  "cats": ["童装/婴儿装/亲子装", "套装", "套装", null],
  "gallery": [
    { "url": "<轮播图 URL>", "type": 1, "file_id": null },
    { "url": "<详情图 URL>", "type": 2, "file_id": null, "width": 750, "height": 1000 }
  ],
  "goods_properties": [
    {
      "template_pid": 671051, "template_module_id": 92007, "ref_pid": 349, "pid": 7,
      "vid": 10348, "value": "棉", "value_unit": "", "content": ""
    },
    {
      "template_pid": 671428, "template_module_id": 92007, "ref_pid": 3292, "pid": 16,
      "vid": 10571, "content": "棉",
      "table_info_dto": { "table_value_list": [{ "value": "100", "unit": "%" }] }
    },
    {
      "template_pid": 671071, "template_module_id": 92008, "ref_pid": 843, "pid": 232,
      "vid": 60465, "value": "黑色", "value_unit": "", "parent_spec_id": 8640, "spec_id": 49751,
      "note": "", "img_url": "<img.pddpic.com url>", "group_id": 3
    }
  ],
  "skus": [{
    "id": 0, "limit_quantity": 999999, "out_sku_sn": "", "is_onsale": 1,
    "pre_sale_time": 0, "is_sku_group_pre_sale": 0,
    "multi_price_in_yuan": "17.90", "price_in_yuan": "33.40",
    "multi_price": 1790, "price": 3340,
    "quantity_delta": 10, "quantity": 0,
    "thumb_url": "<img.pddpic.com url>", "weight": 0,
    "spec": [
      { "parent_id": 8640, "parent_name": "颜色分类", "spec_id": 49751, "spec_name": "黑色", "is_custom": 0 }
    ]
  }],
  "groups": {
    "single_price": 0, "group_price": 0, "carnival_price": null,
    "customer_num": 2, "buy_limit": 999999, "order_limit": 999999,
    "regular_limit": null, "regular_limit_duration": null,
    "min_num_of_order": null, "community_group_buying": 0
  },
  "market_price_in_yuan": "50.00",
  "market_price": 5000,
  "cost_template_id": 545736332677433,
  "two_pieces_discount": 95,
  "shipment_limit_second": 172800,
  "goods_type": 1,
  "is_refundable": 1,
  "second_hand": 0,
  "propertys_tid": 63525,
  "size_spec_id": null,
  "is_size_spec_sync_detail": 0,
  "is_draft": false,
  "is_pre_sale": 0,
  "is_customs": 0,
  "country_id": "0",
  "origin_country_id": 0,
  "processing_charges": 0,
  "processing_charges_in_yuan": "0",
  "processing_charges_type": 0,
  "is_auto_save": false
}
```

> 实测关键发现：`market_price_in_yuan`、`skus[].multi_price_in_yuan`、`skus[].price_in_yuan` 为服务端必填价格字符串（仅传分整数会报错 `2000000 "价格参数不完整"`）；`validate_message`、`validate_message_v2` 与 `crawlerInfo` 为可选字段，省略即可正常保存；`size_spec_id: null` 保持尺码表关闭状态。

### 5.2 `decoration/commit/save` — 保存详情图

```json
{
  "goods_commit_id": 208700604622,
  "goods_id": 1042058493807,
  "decoration_floor_list": [
    {
      "type": "image",
      "content_list": [{
        "img_url": "<img.pddpic.com url>",
        "file_id": null,
        "height": 800,
        "width": 750
      }]
    }
  ]
}
```

> 注意请求与返回键名不对称：`decoration/commit/save` 请求键为 `decoration_floor_list`，而 `decoration/commit/query/V2` 返回键为 `floor_list`（服务端回读可能附带 `floor_id`、`priority`、`key` 并归一化 `img_url`）；**每张详情图须独占一个 `{ type: "image", content_list: [singleImage] }` 楼层**（单楼层塞入多图时 `decoration/commit/save` 虽返回 `success: true`，但服务端静默丢弃导致 `query/V2` 读回 `floor_list` 为空）。详情装修与 `action/edit` 实测 100% 独立，再次调用 `action/edit` 不会清空已保存详情图。商家后台只读核验观察到：旧草稿样本右侧快捷编辑面板显示 `已上传20/50张`（`quickImgsLoaded=20`），而左侧预览 iframe 无头模式下 `imgLoaded=0`（待有头环境对照复核）；新建草稿样本 `floor_list` 为 `26` 条（`width=750`，总高 `24561px`，首层 `750×1074`），编辑器显示 `已上传26/50张`（`quickImgsLoaded=26`）。`type`: `"image"` 纯图 / `"text"` 文字+图 / `"video"` 视频。

### 5.3 关键字段说明

| 字段 | 说明 |
|------|------|
| `goods_commit_id` | 草稿 ID，`create_new` 返回 |
| `goods_id` | 商品 ID，`create_new` 返回 |
| `cat_id` / `cat_ids` / `cats` | 叶子类目 ID / 4 位 ID 路径（三级类目末位 `0`）/ 4 位名称路径（末位 `null`） |
| `gallery` | 轮播图 `[{ url, type: 1, file_id: null }]` 与详情图 `[{ url, type: 2, file_id: null, width, height }]` 合并数组 |
| `goods_properties` | 常规属性（`control_type` 0/1/18，含 `table_info_dto`）与 `spec_module` 规格属性（颜色项带 `img_url`）合并数组 |
| `market_price` / `market_price_in_yuan` | 市场参考价（分整数 + 元字符串，必填） |
| `skus[].price` / `price_in_yuan` / `multi_price` / `multi_price_in_yuan` | 单买价 / 拼团价（分整数 + 元字符串，必填） |
| `skus[].quantity_delta` | 库存增量（`quantity: 0`） |
| `skus[].spec` | `[{ parent_id, parent_name, spec_id, spec_name, is_custom }]`。普通商品新建草稿时，模板匹配和按名称查询得到的规格均传 `is_custom: 0`，该字段表示消费者定制。 |
| `groups.customer_num` / `community_group_buying` | 成团人数（默认 `2`）/ 社区团购标志（`0`） |
| `cost_template_id` | 运费模板 ID |
| `two_pieces_discount` | 满件折扣整数（`50..99`，对应 5.0–9.9 折） |
| `propertys_tid` | 属性模板根 `id`（从 `draco-ms/mms/template/mall` 获取） |
| `size_spec_id` | 传 `null` 保持尺码表关闭 |
| `validate_message` / `validate_message_v2` / `crawlerInfo` | 仅 React UI 附带，直调 `action/edit` 实测可省略 |

---

## 六、属性下拉自动填充

### 6.1 属性模板接口

`GET /draco-ms/mms/template/mall?catId={catId}`

返回每个属性的预定义选项列表：

```json
{
  "modules": [{
    "id": 72984,
    "propertys": [{
      "id": 471217,
      "name_alias": "重要面料俗称",
      "pid": 7,
      "required": true,
      "values": {
        "content": [
          {"vid": 100, "value": "棉"},
          {"vid": 101, "value": "聚酯纤维"},
          // ...
        ]
      }
    }]
  }]
}
```

### 6.2 自动匹配流程

```
源属性 (DOM): {key: "面料/材质", values: ["棉"], ref_pid: -1103}
      ↓ ref_pid 或 name_alias 模糊匹配
模板属性:     {name_alias: "重要面料俗称", pid: 7, values: [{vid:100, value:"棉"}, ...]}
      ↓ value 文本匹配
填入 payload: {template_pid: 471217, pid: 7, vid: 100, value: "棉"}
```

### 6.3 匹配注意事项

| 问题 | 说明 |
|------|------|
| 属性名差异 | 消费者端 `面料/材质` vs 模板端 `重要面料俗称`，优先用 `ref_pid` 匹配 |
| 多值属性 | `流行元素: ["印花","条纹"]` 需逐个匹配 vid |
| 跨类目差异 | 不同类目属性模板完全不同 |
| 匹配失败 | 非必填跳过，必填提示用户手选 |

---

## 七、图片上传

### 7.0 当前实现：纯 JS 直传（无需 DOM `<input type="file">`）

实测验证（2026-12-13）的 API-first 上传链路：

1. 经 `mmsRequestClient` 调用 `POST /galerie/business/get_signature`，请求体 `{ bucket_tag: "mms-material-img" }` → 获取 `result.signature`（`mms-material-img` 返回 `img.pddpic.com`，轮播图/SKU 预览图/详情图通用）。
2. 将本地临时图片通过标准 `fetch("https://file.pinduoduo.com/v3/store_image", { method: "POST", body: formData })` 上传（multipart 字段为 `upload_sign` 与 `image`，无需 `Anti-Content` 请求头）。
3. 响应 JSON 返回 `{ url, width, height, size, etag }`，可直接写入 `action/edit`（`gallery`、`skus[].thumb_url`、`goods_properties[].img_url`）与 `decoration/commit/save`（`decoration_floor_list`）。
4. `finally` 中清理临时文件；错误与日志严禁泄露原始 URL 或上传签名。

### 7.1 历史抓包记录（已退役）：Playwright `setInputFiles`

> 历史 DOM 上传路径已随 UI 发布模式一并退役，当前生产链路统一使用 7.0 纯 JS 直传；以下 7.1–7.4 仅保留 2026-05 抓包记录供参考。

通过 Playwright 操作 file input，页面 JS 自动完成三步上传（自带 Anti-Content）：

```javascript
const fileInput = page.locator('input[type="file"][accept*="image"]').first();
await fileInput.setInputFiles(['/tmp/carousel_0.png', '/tmp/carousel_1.png']);
await page.waitForResponse(r => r.url().includes('upload_complete'));
```

### 7.2 底层流程（页面 JS 自动执行）

```
file input change → upload_init → upload_part → upload_complete → img_url + file_id
```

### 7.3 file input 布局 (连衣裙类目)

| index | accept | 用途 |
|:-----:|--------|------|
| 0 | image/jpeg,png | **商品轮播图** |
| 1-3 | video/* | 商品/讲解/商详视频 |
| 4 | image/jpeg,png | 白底图 |
| 5 | image/jpeg,png | 长图 |
| 6 | image/jpeg,png | 商品素材 |
| 7 | image/jpeg,png | 详情图 |

### 7.4 完整流程

```
[1] 从源商品 DOM 提取图片 URL
[2] HTTP 下载到本地临时文件（pddpic.com CDN 无需 cookie）
[3] Playwright setInputFiles 注入 → 等待 upload_complete 响应
[4] 页面自动将 img_url 写入表单 gallery[] / decoration
[5] 后续 edit payload 自动包含上传后的 CDN URL
[6] 清理临时文件
```

### 7.5 注意事项

| 约束 | 说明 |
|------|------|
| 轮播图要求 | 后台编辑页提示：比例 `1:1` 或 `3:4`，宽高均 `> 480px`，单张 `<= 3MB`，最多 `10` 张（当前 CLI 仅做数量上限 `10` 截断与告警） |
| 详情图要求 | 后台编辑页在 `detail_gallery_limit: false` 类目上限 `50` 张 / `<= 35000px`、`true` 时 `100` 张 / `<= 60000px`（`is_image_compress` 来源端点待实测，宽度推荐 `750px`）；当前 CLI 上限固定 `100` 张并透出截断告警 |
| 格式 | 仅 JPEG / PNG |
| 多文件 | 逐张申请一次性签名并顺序上传（`pdd-cli` 精简路径） |

---

## 八、反检测实验记录

rawData SSR 数据被服务端固定脱敏，以下 jshook 工具均**无法**绕过：

| 工具 | 效果 | 原因 |
|------|:---:|------|
| stealth_inject | ❌ | 服务端 SSR 策略，非客户端检测 |
| antidebug_bypass | ❌ | 同上 |
| stealth_configure_jitter | ❌ | CDP 时序不影响 SSR |
| Camoufox (Firefox) | ❌ | PDD 对 Firefox 返回极简降级页面 |
| iPhone 14 Pro Max 模拟 | ❌ | 设备模拟不改变服务端策略 |
| evaluateOnNewDocument 拦截 | ❌ | 破坏页面初始化 |

**结论**: rawData/SSR 在有登录态时依然被脱敏 (`window.rawData = null`, `__PDD_RAWDATA__` 元素不存在)。
完整数据来自 `oak/integration/render` XHR → `encrypt_info` 加密传输 → 客户端 JS 解密 → DOM 渲染。
catID 等结构化字段仅存在于加密载荷中，不暴露到 DOM 或 JS 全局变量。
**数据提取只能走 DOM 路径**。jshook 工具解决客户端检测，对服务端加密策略无效。

---

## 九、类目 ID 解析

### 9.1 消费者端类目 ID

从页面 JS 状态 `initDataObj.goods` 提取 `catID1/2/3/4`。
**与商家端 `cat_ids` 是同一 ID 体系**，可直接用于发布 payload。

### 9.2 第三方类目名称 API（已下线，历史侦察记录）

> **已退休**：`category-resolver.js`、`categoryApiBase` 与 `PDD_CATEGORY_API_BASE` 已从运行时移除。现网发布链路直接通过商家端 `GET /vodka/v2/mms/category/detail?catId={catId}` 获取 `cat_id_1..4` / `cat_id_1_name..4_name` 与资质状态，并由 `POST /vodka/v2/mms/categories/isOpenToMall` 校验类目开放状态。以下内容仅保留作早期侦察记录。

原接口：`GET https://api.gj.dangxun.com/api/v1/crx/PddCate?last_cate_id={catID}`

响应:
```json
{
  "code": 1,
  "data": {
    "root": "母婴玩具",
    "cates": ["童装/婴儿装/亲子装", "T恤", "T恤"],
    "all_root": ["家居生活", "家纺家具家装", "数码电器", "服饰箱包", "母婴玩具", ...]
  }
}
```

### 9.3 原类目填充流程（已下线）

```
消费者端: catID1=8439, catID2=8449, catID3=8477
  ↓
原第三方 API（已下线）: PddCate?last_cate_id=8477
  → root="服饰箱包", cates=["女装/女士精品","连衣裙","连衣裙"]
  ↓
直接构造 payload:
  cat_id:  8477
  cat_ids: [8439, 8449, 8477, null]
  cats:    ["女装/女士精品", "连衣裙", "连衣裙", null]
```

无需商家端类目搜索 API。

### 9.4 实测验证

| catID | 解析结果 |
|:--|:--|
| `8439→8449→8477` | 服饰箱包 → 女装/女士精品 → 连衣裙 |
| `14966→14967→15000` | 母婴玩具 → 童装/婴儿装/亲子装 → T恤 |

---

## 十、表单加载 API 完整时序 (实抓)

```
Phase 1 — 创建草稿:
  POST /glide/v2/mms/edit/commit/create_new
  GET  /vodka/v2/mms/cat1List
  POST /martell-ms/mms/query/spu/template

Phase 2 — 表单初始化:
  GET  /draco-ms/mms/template/mall?catId=xxx          ← 属性模板(65KB)
  POST /glide/v2/mms/query/mall/commit_letter/query
  POST /glide/v2/mms/query/rules/limit/new
  GET  /vodka/v2/mms/category/detail?catId=xxx

Phase 3 — 编辑器加载:
  POST /glide/v2/mms/query/commit/detail
  POST /glide/v2/mms/query/country/list
  POST /glide/v2/mms/query/certificate/property/white_list

Phase 4 — SKU:
  POST /glide/v2/mms/query/spec/name/list
  POST /glide/forward/cabernet/mms/sizespec/query/class/id/cat
  POST /glide/forward/cabernet/mms/sizespec/query/meta
  POST /draco-ms/mms/template/property/value/img

Phase 5 — 运费:
  POST /express_inf/cost_template/get_list
  POST /express_inf/cost_template/get_one
  POST /glide/v2/mms/query/costtemplate/validate

Phase 6 — 详情图:
  POST /glide/forward/gorse/.../decoration/commit/query/V2
  POST /glide/forward/gorse/.../decoration/preview

Phase 7 — 校验:
  POST /glide/v2/mms/query/property/weak_verify
  POST /glide/v2/mms/query/goods/can_edit
  POST /glide/v2/mms/query/goods/lock_info
  POST /martell-ms/mms/spu/cat_control_info
  POST /glide/forward/smart-goods/mms/query/recommendation
```
