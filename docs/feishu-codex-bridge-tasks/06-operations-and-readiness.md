# 任务 06：管理入口、依赖就绪诊断与故障统计

> 优先级：P2。状态：待实现设计；2026-12-09 静态源码依据。
> 本轮只创建文档，没有启动服务、探测依赖、读取环境凭据、发送消息或修改配置。测试、构建和验证未运行。
> 新管理接口、模块和界面是建议；不是已开放的运维能力。任务导航见 [任务 01](01-feishu-task-control.md)。

## 1. 当前事实和缺口

- [app.ts](../../apps/gateway/src/app.ts) 的 `/healthz` 仅返回 `{status: 'ok'}`，说明 HTTP 进程响应，不证明 DB、Redis、Worker、飞书或模型已就绪。
- [lark-ingress-leader.ts](../../apps/gateway/src/lark-ingress-leader.ts) 已有 Redis 租约、丢失时停止接收、待命重试等行为，不应再用“本机有 443 连接”替代。
- [compose.yaml](../../compose.yaml) 对 PostgreSQL、Redis 配置健康检查，Gateway/Worker 有重启策略；缺少应用依赖聚合及受控诊断视图。
- [github-actions-execution-reconciler.ts](../../apps/worker/src/github-actions-execution-reconciler.ts) 已负责远端终态对账与租约续期，不应再创建另一套盲目重启/重跑机制。
- 当前没有管理员网页登录会话、CSRF 防护和 `admin-web` 实现。架构文档中的控制台属于后续方向。

缺口是最小化的运行状态、可解释诊断、故障分类统计及有身份边界的操作入口。不能用“管理页登录码”替代企业成员和工作区授权。

## 2. bridge 对应实现

| bridge 源码 | 实现内容 | 可借鉴点 |
| --- | --- | --- |
| [src/server.ts](../../../feishu-codex-bridge/src/server.ts) `/`、`/logs`、`/settings`、`/api/*` | 状态、任务、消息和配置管理页 | 聚合状态和清楚的操作入口 |
| 同文件 `analyzeEvolutionWindow` | 按窗口统计发送失败、超时、继续短句误判、重复确认和缺 thread | 用实际证据决定优化，不把固定规则称为学习模型 |
| [scripts/health-check.ps1](../../../feishu-codex-bridge/scripts/health-check.ps1) | 每次检查健康、端口、连接、token 和运行时长，异常重启 | 周期发现失联；检查内容需改造 |
| [tools/installer/OneClickInstaller.cs](../../../feishu-codex-bridge/tools/installer/OneClickInstaller.cs) | 创建登录启动和定时检查任务 | 降低部署与日常使用成本 |
| [scripts/build-onefile-installer.ps1](../../../feishu-codex-bridge/scripts/build-onefile-installer.ps1) | 从 `.env.example` 生成安装初始配置 | 发布包不携带个人配置；DeepAuto 仍需独立供应链策略 |

不复制的部分：全局共享登录码、管理页展示授权码、直接写 `.env`、原始消息日志、任意 443 连接判为飞书在线、运行 20 分钟即判卡住，以及无沙盒 Codex 自动读配置并改本机代码。

## 3. 分阶段范围

### 3.1 第一阶段：无 Web 管理权限的安全诊断

保留 `/healthz` 作为无依赖的 liveness。新增内部 `/readyz` 或等价监控接口，公网只返回 ready/degraded/not-ready 和通用类别；详细依赖状态只对受信任运维身份可见。

先在已授权管理员私聊提供确定性 `/ops status`，通过任务 01 的独立控制通道查询安全投影；不允许模型选择操作目标，不引入公开修复 API。

### 3.2 第二阶段：只读管理控制台

先完成企业 OIDC、服务端 session、subject 到 active WorkspaceMember 的映射、工作区范围、CSRF、Cookie 和审计，再接只读界面。

第一版页面仅显示任务/执行状态、公开号、耗时、队列延迟、故障类别及统计。不显示原始指令、私有资源、解密回复、token、原始 webhook、底层地址或敏感配置值。

### 3.3 第三阶段：少量受控操作

暂停新任务、恢复准入、请求取消分别复用既有控制服务；配置只能修改列入白名单的非敏感工作区参数并采用版本/CAS，不接受任意 key-value 或 shell。

凭据管理采用 secret manager 写入/轮换流程，界面最多显示已配置、版本和就绪类别，不读回值。UNKNOWN 核验/补救仍由既有独立设计约束，不能在控制台加通用“重试”按钮。

## 4. 就绪模型与探针设计

| 依赖/能力 | 建议依据 | 不应如何判断 |
| --- | --- | --- |
| DB | 短超时最小只读探针、必要 schema 版本 | HTTP 进程活着即数据库可用 |
| Redis | 受限连通性探针和最近结果 | 临时建任务/删 key 验证可写 |
| 飞书入口 | 租约角色、接收开关、SDK 生命周期和最近故障类别 | 无业务消息就判离线；任意 443 连接即在线 |
| Worker | 服务端登记的实例心跳、支持能力、租约新鲜度 | 主机进程名或容器存在即就绪 |
| GitHub 执行 | 配置完整、近期已验证绑定/读探针和当前对账状态 | workflow_dispatch 成功即任务成功 |
| 模型 | 配置完整、最近受控请求结果 | 每次健康检查生成用户任务或直接暴露上游响应 |
| OAuth/飞书资源 | 仅当前用户任务内按范围校验 | 健康检查枚举用户 token、刷新全部连接或读取私人文档 |

没有 SDK 提供的可信连接状态时标为 `unknown`/`not-observed`，不能编造已连接。待命 Gateway 没有入口连接是正常角色，不等于整个服务不可用。

探针有独立超时、并发上限、缓存和熔断；`/readyz` 读取近期结果，不为每个 HTTP 请求重复访问外部服务。缺少关键依赖阻止新工作，已有任务的终态和取消调度尽可能继续。

## 5. 指标、故障与复盘

指标只存有限枚举、时间和数量，避免 actorId/conversationKey/messageId/URL 等高基数字段作为标签：

- 入站拒绝类别、持久化失败、重复事件数、入口租约角色。
- 消息排队时长、任务启动延迟、执行耗时、callback 延迟。
- 取消请求/对账状态、UNKNOWN 数量、最终回复投递类别。
- 模型/飞书/GitHub 请求的受控错误类别、超时和限流次数。
- 有任务 03 后再统计确定性方案确认的无效/过期/歧义次数，不记录用户短句。

按 workspace 权限聚合，限制小样本和跨成员可见范围；普通成员不获得整个工作区运营数据。必要的内部关联保留在受权 DB 查询中，面向用户使用随机公开号。

复盘按固定规则输出“某类别失败增加、建议排查某模块”，不读取消息/工具正文生成报告，不自动改 prompt、路由、权限或代码。无样本、探针过期和查询失败必须分别呈现，不能合并成健康。

## 6. 管理认证和操作安全

Web OIDC 必须验证 issuer、audience、state、nonce 和受控 redirect；session 采用 Secure/HttpOnly/SameSite、有限有效期、注销和权限撤销处理。GET 只读，写操作需要 CSRF 与服务端角色重验，CORS 不作为认证。

服务端从 session 派生主体，再查 workspace 成员关系；路径/请求中的 workspace 或公开号只定位资源。所有操作重新检查 active、角色、目标归属和状态。

暂停准入不停止处理取消、最终 callback 和已落库投递。不要仅使用现有 GitHub Dispatcher 的 pilot provider 就宣称飞书也暂停：需显式接入飞书聊天、资源写入、PR 和分析的新任务准入，OAuth callback/已有执行收尾保持可用。

自动恢复仅限确定性的进程重启/租约重新取得等已有运维动作；不重跑未知外部操作，不让 Codex 自动修复生产代码，不修改仓库安全设置或自动部署。

## 7. 涉及文件

| 文件 | 计划职责 |
| --- | --- |
| `apps/gateway/src/health.ts`（新增）、`app.ts`、`gateway-bootstrap.ts` | 区分存活/就绪、内部详细投影及探针装配 |
| `apps/gateway/src/lark-ingress-leader.ts` | 仅暴露安全租约生命周期状态，不泄露 Redis key/token |
| `apps/worker/src/worker-health.ts`（新增）、`worker-bootstrap.ts` | 有界实例心跳及能力状态 |
| `packages/db/src/operations-status.ts`（新增）、`index.ts` | 按受权工作区返回最小任务/故障聚合 |
| `packages/db/prisma/schema.prisma`、必要迁移 | 仅在需持久化心跳、工作区操作策略时新增，避免保存请求正文 |
| `apps/gateway/src/pilot-admission.ts`、`lark-ingress.ts`、相关 Worker | 明确暂停覆盖范围，执行前重验而不阻塞收尾 |
| `apps/gateway/src/admin-auth.ts`、`admin-routes.ts`（后续新增） | OIDC/session、CSRF、角色与安全管理 API |
| `apps/admin-web/`（后续新增） | 只读控制台先行；补 package scripts 和构建依赖 |
| `compose.yaml`、部署说明 | 内部探针、监控网络、服务重启边界，不开放管理端口到公网 |
| 对应认证、DB、就绪、聚合和准入测试 | 撤销、越权、探针失效、暂停与收尾并存 |

不为诊断重用 OAuth token 加解密接口，也不把运维查询结果交给模型。若外部监控系统已有能力，优先接入安全指标，不重复自建完整日志平台。

## 8. 实施顺序、回滚与未来验收

先做只读聚合与探针，再接管理员私聊；随后建设 Web 身份和只读页，最后才开放暂停/取消等少量控制。可独立交付，不把 Web UI 作为诊断上线的前置条件。

未来覆盖：liveness 与 DB 故障分离、Redis 失联、SDK 状态未知、待命实例正常、Worker 心跳过期、探针限流、已撤销管理员、CSRF/跨 workspace、统计无正文/高基数泄露、暂停阻止新工作但允许取消和 callback、没有自动代码修复和 UNKNOWN 重试。

关闭管理接口不影响基础消息和执行链路；探针故障不得通过改为全绿掩盖。保留诊断类别和权限审计，不批量清理故障记录。

## 9. 前置决策和交付门槛

需确定管理员角色、企业 OIDC 提供方、监控网络、就绪判定、告警阈值及指标保留策略；没有身份系统时不开放管理 Web 写接口。

与 [UNKNOWN 恢复设计](../17-feishu-unknown-recovery-design.md)、[数据治理](../18-feishu-data-governance-retention-design.md) 和 [受控试运行](../pending-tasks/02-controlled-pilot-rollout.md) 保持一致。未来 PR 涉及认证、Gateway、队列和执行状态，需要 review plan、code-reviewer、execution-safety-reviewer；当前验证暂停，未执行。
