# 拼多多商家后台上货表单结构分析

> 基于真实商家后台页面抓取（2026-07-09）
> URL: https://mms.pinduoduo.com/goods/goods_add/index
> 测试类目：童装/婴儿装/亲子装 > T恤/打底衫
> **状态说明**：本文档记录历史商家后台 DOM 表单结构调研；原 UI 表单自动填充路径已整体退役，当前 `goods publish` 统一走纯 API-first 流水线（参见 `docs/goods-publish-api-recon.md` 与 `.trellis/spec/services/goods-publish.md`）。

---

## 一、表单整体结构

表单分为 **3 个主区块**，每个区块有独立的序号标识：

```
1️⃣ 基本信息
   - 商品轮播图
   - 商品标题
   - 商品属性（填写率显示）
   - 商品视频（可选）
   - 商品详情

2️⃣ 规格与库存
   - 商品规格（颜色分类 + 尺码/自定义规格）
   - 价格及库存表格
   - 商品参考价
   - 满件折扣

3️⃣ 服务与承诺
   - 商品类型（普通/海外进口）
   - 是否二手/定制/预售
   - 承诺发货时间
   - 运费模板
   - 承诺（7天无理由/假一赔十）
```

---

## 二、核心字段详解

### 2.1 基本信息区

#### 2.1.1 商品轮播图
**selector**: `input[type="file"][accept*="image"]`（文件上传）
**要求**: 宽高比 1:1 或 3:4，宽高均 ≥480px，大小 ≤3M，最多 10 张
**交互**: 拖拽可调整顺序
**状态**: `已上传0/10张`

#### 2.1.2 商品标题
**selector**: `input[placeholder*="商品标题组成"]`
**测试 ID**: `data-testid="beast-core-input-htmlInput"`
**要求**: 最多 30 个汉字（60 字符）
**提示**: "商品标题组成：商品描述+规格"

#### 2.1.3 商品属性
**特征**:
- 显示 **填写率 0%**（动态计算）
- 警告文案: "请准确填写属性，有利于商品在搜索和推荐中露出，错误填写可能面临商品下架或流量损失"
- 每个属性字段都是 `input[placeholder="请选择"]` 或 `input[placeholder="请输入"]`

**关键属性（测试类目）**:
| 属性名 | 类型 | 是否必填 | 选择器特征 |
|--------|------|---------|-----------|
| 品牌 | 输入+搜索 | 重要 | `input[placeholder*="请输入品牌名称搜索"]` |
| 适用性别 | 下拉选择 | **重要** | label 包含 `重要适用性别` |
| 面料俗称 | 下拉选择 | **重要** | label 包含 `重要面料俗称` |
| 袖长 | 下拉选择 | **重要** | label 包含 `重要袖长` |
| 流行元素 | 下拉选择 | 可选 | |
| 图案 | 下拉选择 | 可选 | |
| 商品货号 | 文本输入 | 可选 | `input[placeholder="请输入"]` |
| 适用季节 | 下拉选择 | 可选 | |
| 厚薄 | 下拉选择 | 可选 | |
| 衣长 | 下拉选择 | 可选 | |
| 功能 | 下拉选择 | 可选 | |
| 适用年龄段 | 下拉选择 | 可选 | |
| 风格 | 下拉选择 | 可选 | |
| 上市时节 | 下拉选择 | 可选 | |
| 平方克重 | 下拉选择 | 可选 | |
| 是否加绒 | 下拉选择 | 可选 | |
| 领型 | 下拉选择 | 可选 | |

**注意**: 
- 标注 **"重要"** 的属性会影响填写率计算
- 所有 `input[placeholder="请选择"]` 字段需要点击后触发下拉框
- `input[placeholder="请输入品牌名称搜索"]` 支持搜索联想

#### 2.1.4 商品详情
**两种编辑模式**:

1. **快捷编辑** (`button` 包含 `快捷编辑` 文本)
   - 仅支持图片上传（最多 50 张）
   - 拖拽可调整顺序
   - 图片空间上传 / 本地上传

2. **装修商详** (`button[data-testid="beast-core-button"]` 包含 `装修商详` 文本)
   - 富文本编辑器
   - 可添加文字/图片、商品组件、高级组件

**默认行为**: 若未编辑，轮播图会自动填充至图文详情

---

### 2.2 规格与库存区

#### 2.2.1 商品规格（多 SKU 配置）

##### 颜色分类
**选择器结构**:
```html
<input placeholder="选择或输入主色" type="text" class="IPT_input_5-188-0" 
       data-testid="beast-core-input-htmlInput" value="">
<input placeholder="备注（偏深/浅等）" type="text" class="IPT_input_5-188-0" 
       data-testid="beast-core-input-htmlInput" value="">
<button>本地上传</button> <!-- 上传色卡图片 -->
```

**交互说明**:
- 点击主色输入框 → 弹出标准颜色选择器
- 可额外填写颜色备注（如"偏深"、"偏浅"）
- 支持本地上传色卡图片

##### 尺码/规格选择
**模板选择器**:
```html
<input placeholder="未使用模板" type="text" class="IPT_input_5-188-0" 
       data-testid="beast-core-input-htmlInput">
<a href="#">全部尺码表</a>
```

**尺码类型切换**（单选）:
- `input[type="radio"]` + `label` 包含 `身高`（默认选中）
- `input[type="radio"]` + `label` 包含 `国际标准`

**尺码值选择**（多选）:
```html
<label><input type="checkbox" value="on"> 全选以下规格值</label>
<label><input type="checkbox" value="on"> 48</label>
<label><input type="checkbox" value="on"> 52</label>
<label><input type="checkbox" value="on"> 59</label>
<!-- ... 更多尺码 -->
```

**自定义规格**:
- `input[placeholder="自定义参考分类"]` 可输入自定义规格值
- `button[data-testid="beast-core-button"]` 包含 `添加规格类型` 文本 → 新增规格维度（如"款式"、"口味"）

**新功能**:
- `button` 包含 `AI添加规格` 文本 → 自动识别商品图片并生成规格

##### 多 SKU 组合生成规则
**示例**:
```
颜色: [红色, 蓝色]
尺码: [S, M, L]

→ 自动生成 6 个 SKU 组合:
  红色-S, 红色-M, 红色-L,
  蓝色-S, 蓝色-M, 蓝色-L
```

#### 2.2.2 价格及库存表格

**表头结构**（抓取结果）:
```javascript
["*库存", "*拼单价(元)", "*单买价(元)", "规格编码", "商品编码", "状态"]
```

**表格 class**: `TB_tableWrapper_5-188-0`

**单行输入框**（5 个字段）:
```html
<!-- 库存 -->
<input placeholder="请输入" type="text" 
       data-testid="beast-core-input-htmlInput" value="">

<!-- 拼单价 -->
<input min="0" placeholder="请输入" type="text" 
       data-testid="beast-core-inputNumber-htmlInput" value="">

<!-- 单买价 -->
<input min="0" placeholder="请输入" type="text" 
       data-testid="beast-core-inputNumber-htmlInput" value="">

<!-- 规格编码 -->
<input placeholder="请输入" type="text" 
       data-testid="beast-core-input-htmlInput" value="">

<!-- 商品编码 -->
<input placeholder="请输入" type="text" 
       data-testid="beast-core-input-htmlInput" value="">
```

**状态列**: 显示 `已启用`（只读，无输入框）

**全屏编辑**: `<a href="#">全屏编辑</a>` → 打开弹窗批量编辑 SKU

**库存扣减方式**: 固定为 `支付成功减库存`（当前类目无选项）

#### 2.2.3 商品参考价
**选择器**:
```html
<input placeholder="应大于商品最大单买价" min="0" max="10000000" 
       type="text" class="IPT_input_5-188-0" 
       data-testid="beast-core-inputNumber-htmlInput" 
       data-tracking-click-viewid="goods_advice_price" value="">
```
**单位**: 元（后缀显示）
**校验**: 必须大于商品最大单买价

#### 2.2.4 满件折扣
**选择器**:
```html
<input placeholder="5.0~9.9" type="text" class="IPT_input_5-188-0" 
       data-testid="beast-core-input-htmlInput" 
       data-tracking-viewid="count_discount" value="9.5">
```
**固定配置**: `满2件` × `<输入折扣>` 折
**默认值**: `9.5` 折
**校验**: 5.0 ~ 9.9 范围
**提示**: "商品满件折扣与店铺内设置的优惠券、店铺购物车、新客立减等优惠均不叠加"

**动态显示**: `折后拼单价：--元`（实时计算）

---

### 2.3 服务与承诺区

#### 2.3.1 商品类型（单选）
```html
<input type="radio" checked> 普通商品
<input type="radio"> 海外进口
```
**默认**: 普通商品

#### 2.3.2 是否二手（单选）
```html
<input type="radio" checked> 非二手
<input type="radio"> 二手
```
**默认**: 非二手

#### 2.3.3 是否定制（单选）
```html
<input type="radio" checked> 非定制
<input type="radio"> 部分库存定制
```
**默认**: 非定制

#### 2.3.4 是否预售（单选）
```html
<input type="radio" checked> 非预售
<input type="radio"> 定时预售
<input type="radio"> 时段预售
<input type="radio"> 规格预售
```
**默认**: 非预售

#### 2.3.5 承诺发货时间（单选）
```html
<input type="radio" checked> 48小时发货及揽收
<input type="radio"> 24小时发货及揽收 获额外流量扶持
<input type="radio"> 当日发货及揽收
```
**默认**: 48小时发货及揽收

**周边发货时间**（可选复选框）:
```html
<input type="checkbox"> 周边区域提前至当天发货及揽收，享发货享时效权益 推荐
```

#### 2.3.6 运费模板（单选）
```html
<input type="radio" checked> 新疆西藏收费默认模板 推荐
<input type="radio"> 其他模板
<input type="radio"> 同城配送
```
**默认**: 新疆西藏收费默认模板

**包邮配送区域**: 显示已配置的省份列表（只读）
**买家付运费区域**: 显示西藏、新疆的计费规则（只读）
**不配送区域**: 香港、澳门、台湾（只读）

#### 2.3.7 承诺（多选）
```html
<input type="checkbox"> 7天无理由退货
<input type="checkbox"> 假一赔十
```
**提示**: 该类商品，必须支持【7天无理由退换货】服务

---

## 三、与现有代码的对照

> 下表反映迁移至纯 API-first 流水线后的对应关系（原 DOM 表单填充模块已退役）。

### 3.1 已处理字段

| 必填项 | 当前 API-first 实现 | 抓取字段 | 状态 |
|--------|-------------------|---------|------|
| 商品类目 | `openDraft()` (`category/detail` + `isOpenToMall` + `create_new`) | — | ✅ 已处理 |
| 商品标题 | `buildApiEditPayload()` (`goods_name`) | `@e10` | ✅ 已处理 |
| 主图（轮播图） | `uploadCarouselViaApi()` (`api-media-uploader.js`) | `input[type="file"]` | ✅ 已处理 |
| 商品规格价格 | `resolveApiSpecIds()` + `buildApiEditPayload()` (`skus[]`) | `@e80`~`@e84` | ✅ 单 SKU / 已验证的颜色×尺码多 SKU |
| 商品参考价 | `buildApiEditPayload()` (`market_price` / `market_price_in_yuan`) | `@e85` | ✅ 已处理 |

### 3.2 字段填充现状

| 必填项 | 抓取字段 | 当前 API-first 现状 | 备注 |
|--------|---------|-------------------|---------|
| **多 SKU 规格配置** | `@e39`（颜色），`@e48`~`@e73`（尺码） | ✅ 已实现并真实验证 | 由 `draft-contract.js` 分类角色、`resolveApiSpecIds()` 解析 `spec_id`，未验证维度失败关闭 |
| **按 SKU 定价/库存** | `@e80`~`@e84`（表格行） | ✅ 已实现并真实验证 | 结构化源 SKU 按精确规格组合写入 `skus[]`（含 `*_in_yuan`）并在写前严格校验 |
| 商品属性 | `@e12`~`@e29` | ✅ 已实现并真实验证 | 结构化源属性经 `property-handlers.js` 匹配模板并经 `template/with/property` 动态收敛 |
| 商品详情图 | `@e34`/`@e35`/`@e36` | ✅ 已实现并真实验证 | 经 `api-media-uploader.js` 直传并调用 `decoration/commit/save` + `query/V2` 回查 |
| 满件折扣 | `@e86` | ✅ 已实现并真实验证 | `fullCountDiscountRate`（默认 `0.95`）写入 `two_pieces_discount: 95` 并经写前守卫校验 |
| 商品类型 | `@e87`/`@e88` | ✅ 已固化默认值 | `buildApiEditPayload()` 显式写入已验证的默认字段 |
| 二手/定制/预售 | `@e89`~`@e96` | ✅ 已固化默认值 | `is_pre_sale` / `is_customs` 等默认标量 |
| 发货时间 | `@e97`~`@e99` | ✅ 沿用默认 | 默认 48 小时 |
| 运费模板 | `@e101`~`@e103` | ✅ 已实现并校验 | `cost_template_id` 经写前守卫与 `query/commit/detail` 校验 |

---

## 四、多 SKU 填充流程（已实现）

### 4.1 数据契约

- 源抓取优先保留结构化 `skuDimensions` 与 `skus`；只有结构化维度缺失时才从 `skuText` 回退解析。
- `pricingPlan.skuPricing` 为每个 SKU 保留规格值、库存、拼单价和单买价，禁止用统一价格覆盖结构化售价。

### 4.2 已验证流程

1. `fillSkuDimensions()` 对规格维度分类，只接受已验证的颜色/花色与尺码/尺寸/身高。
2. 颜色和尺码值必须在商家控件中唯一匹配；无法唯一匹配立即返回 `E_BUSINESS`。
3. 等待商家 SKU 表格行数与源 SKU 数量一致，再读取合并单元格后的规格文本。
4. `matchSkuPricingToTableRows()` 按规格值唯一匹配源 SKU 与表格行，不按数组索引猜测。
5. 每行按库存、拼单价、单买价的顺序写入并逐项读回，避免 React 重绘造成字段串写。

### 4.3 安全边界

- 未验证的规格类型失败关闭，不静默退回单 SKU。
- 表格缺失关键列、行数不一致或规格无法唯一匹配时停止保存草稿。
- 真实草稿已核对 18 个 SKU 的规格、库存、拼单价和单买价正确。

---

## 五、下一步实施建议

### 优先级 P0（核心必填项，阻塞发布）
1. ✅ **多 SKU 规格填充**（颜色/尺码已实现并真实验证）
   - 源端保留逐 SKU 价格、库存和规格组合，商家表格按规格值唯一匹配
   - 未验证规格类型、行数不一致或非唯一匹配仍返回 `E_BUSINESS`

2. ✅ **商品详情图上传**（已迁移至纯 JS API 直传）
   - `uploadDetailViaApi()` 复用 `image-handler.downloadImagesToTemp()` 与 `file.pinduoduo.com/v3/store_image`
   - 经 `decoration/commit/save` 与 `decoration/commit/query/V2` 独立持久化与回查；部分失败记录警告，全部失败阻断保存，临时文件在 `finally` 中清理

### 优先级 P1（提高成功率）
3. ✅ **商品属性映射**（已实现并真实验证）
   - 源商品保留结构化属性，商家模板提供平台 ID、输入类型、候选值和必填/重要标记
   - 只接受唯一匹配；动态依赖属性经 `template/with/property` 收敛补齐，非唯一可选属性产生部分告警

4. ✅ **运费模板关联验证**
   - `buildApiEditPayload()` 显式写入 `cost_template_id`，由 `draft-guard.js` 写前校验与 `query/commit/detail` 读回校验双重保护

### 优先级 P2（完整性）
5. ✅ **满件折扣配置**（已实现并真实验证）
   - `fullCountDiscountRate` 默认 `0.95`，支持 `0.50-0.99` 或 `50-99` 格式，步长 `0.01`
   - 在最终保存前唯一定位并读回折扣输入框；真实拦截确认 `8.8` 折对应 `two_pieces_discount: 88`
   - 控件缺失/重复、读回不一致或请求字段缺失/不一致时停止保存

6. ❌ **商品类型/二手/定制/预售**
   - 默认值已选中，大部分场景无需修改
   - 可选实现: 新增参数控制这些单选按钮

7. ❌ **发货时间**
   - 默认 48 小时，可选实现: 参数化

---

## 六、技术决策

### 6.1 颜色选择器弹窗抓取
**方案 A（推荐）**: 
- 在已打开的浏览器中，手动点击颜色输入框
- 用 `snapshot --details` 抓取弹窗 DOM
- 分析弹窗中的颜色选项结构（可能是 `<div class="color-item" data-value="红色">`）

**方案 B**: 
- 在 Playwright 脚本中点击颜色输入框
- 用 `page.waitForSelector('.color-picker-popup')` 等待弹窗
- 用 `page.evaluate()` 抓取弹窗 HTML

### 6.2 SKU 表格填充策略
**方案 A（当前推荐）**: 
- 勾选规格后等待表格生成
- 用 `page.$$('table tbody tr')` 获取所有行
- 逐行填充（假设所有 SKU 同价）

**方案 B（未来扩展）**: 
- 支持按 SKU 组合差异化定价
- 需要解析表格每行的规格组合文本（如"红色-S"）
- 匹配到 `source.skuText` 中的价格（需要源商品支持多价格抓取）

### 6.3 商品属性解析
**当前 `source.properties` 示例**:
```
"商品详情\n材质：纯棉\n风格：休闲\n适用季节：春秋\n..."
```

**解析目标**:
```javascript
[
  { name: '材质', value: '纯棉' },
  { name: '风格', value: '休闲' },
  { name: '适用季节', value: '春秋' }
]
```

**实现**: 新增 `parseProperties(text)` 函数（类似 `parseSkuText()`）

---

## 七、总结

### 已验证的核心发现
1. **多 SKU 配置是两阶段流程**: 先填规格维度（颜色/尺码） → 后填价格库存表格
2. **表格是动态生成的**: 勾选规格值后才会生成对应的 SKU 组合行
3. **规格行必须按值匹配**: 不能按源 SKU 与 DOM 行的数组索引猜测
4. **属性模板来自商家后台响应**: 必填/重要标记和候选值不能从可见文本或固定清单推断
5. **部分属性具有动态依赖**: 真实指针选择后需在同页有界读取新增属性并补齐

### 代码审计结论
当前纯 API-first 流水线（`merchant-draft-editor.js` + `api-media-uploader.js` + `api-payload-builder.js` + `api-dynamic-properties.js` + `property-handlers.js` + `draft-contract.js`）的覆盖范围：
- ✅ **单 SKU 商品**: 可正常发布（标题、主图、单一价格、参考价）
- ✅ **多 SKU 商品**: 已验证颜色/尺码、18 个 SKU 的规格 ID 解析、价格和库存；未知维度失败关闭
- ✅ **商品详情图**: 纯 JS 直传 + `decoration/commit/save` + `query/V2` 回查，保留部分警告与全部失败阻断
- ✅ **商品属性**: 已按实时模板唯一映射，并处理必填、重要、可选和动态依赖属性

### 风险评估
| 风险项 | 严重程度 | 影响 |
|--------|---------|------|
| 未验证的 SKU 维度 | 🔴 高 | 当前失败关闭，需要取得真实模板/接口证据后单独扩展 |
| 商家上传/详情楼层接口漂移 | 🟡 中 | 签名/上传/回查失败时停止保存 |
| 属性模板接口或动态依赖漂移 | 🔴 高 | 无法证明平台字段与候选值时停止保存，不沿用旧位置猜测 |
| 满件折扣请求字段漂移 | 🟢 低 | `two_pieces_discount` 写前校验或读回不一致即停止保存 |

---

**报告完成时间**: 2026-07-09  
**状态复核时间**: 2026-12-14
**分析范围**: 商家后台上货表单完整结构（历史调研）+ 当前 API-first 发布流水线覆盖度对照
**后续行动**: 保持已验证多 SKU、详情图、属性和满件折扣契约；未知规格维度继续失败关闭，不为完成其他字段验证而放宽
