# Project Knowledge Catalog

- .trellis/spec/architecture/index.md — 分层依赖方向、命令执行生命周期与跨层改造
- .trellis/spec/commands/index.md — 命令注册、flags、withCommand runner 与 `--confirm` 写保护
- .trellis/spec/services/index.md — 领域服务边界、数据归一化与商品发布契约
- .trellis/spec/adapter/index.md — Patchright 浏览器、XHR/fetch 捕获、auth/mall 与 fixture mock
- .trellis/spec/infra/index.md — envelope/退出码、脱敏日志、路径配置与 SQLite/密钥存储
- .trellis/spec/frontend/index.md — daemon 控制台前端（Preact/CSP/接管/巡航开关）
- .trellis/spec/standards/index.md — ESM 编码规范、Vitest 测试与验证范围、依赖准入
- .trellis/spec/guides/mini-memory.md — mini-trellis 记忆层约定、session 记录与升级重试规则
- .trellis/spec/guides/index.md — 跨层与复用思考清单
- docs/architecture-overview.md — 整体架构与模块概览
- .trellis/research/goods-list-fields.md — 业务命令 JSON 优先与运维命令直读定位约定
- .trellis/research/captcha-console-mount.md — 控制台挂载官方验证码组件方案否决结论
- .trellis/research/architecture-deepening.md — 架构加深评审候选与待办
- docs/adr/0009-single-command-cold-start-slimming.md — MerchantSession + pdd run 单命令冷启瘦身与多查询计划（已实现于 feat/merchant-session-run）及暂缓 daemon 热浏览器池的权衡结论
