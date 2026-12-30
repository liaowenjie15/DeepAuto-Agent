# DeepAuto Agent：CLI Runtime 与 GitHub Actions Harness 架构决策

> 状态：准备阶段架构基线（尚未进入业务代码实现）  
> 创建日期：2026-10-19  
> 相关文档：[统一 Agent 平台架构](./03-unified-agent-architecture.md) · [飞书机器人第一阶段搭建指南](./01-feishu-bot-setup.md) · [开发工具链基线](./04-development-toolchain-baseline.md)

## 1. 本文结论

DeepAuto 可以借鉴 Grain 的 Niuma，以 **CLI runtime + GitHub Actions Harness** 执行代码任务；但不应把 GitHub Actions 变成所有 DeepAuto 任务的唯一执行平台。

首期采用 **控制面自持、执行面可插拔** 的混合架构：

```text
飞书 / GitHub 事件
  → DeepAuto Gateway
  → Dispatcher
  → PostgreSQL + Redis（任务、授权、审计、锁、队列）
  → ExecutorAdapter
      ├── GitHubActionsExecutor（代码修改、验证、Pull Request）
      └── LocalSandboxExecutor（飞书资源读取与短任务）
  → DeepAuto 接收终态、持久化审计、回执来源 thread / Issue / PR
```

这条路线保留 DeepAuto 已确定的 `Gateway + Worker + Runner Manager` 边界，同时吸收 Niuma 已验证的可靠性能力：快速反馈、同会话串行、会话续跑、状态可见、失败补发与执行隔离。

## 2. Niuma 的参考模型

Niuma 不是 LangChain、CrewAI 等单一 Agent 框架，而是由多个层次组成的执行体系：

1. **GitHub Actions 工作流**：接收 GitHub 事件和后端的 `workflow_dispatch`，准备仓库上下文、密钥、状态卡片和失败兜底。
2. **Niuma Harness**：按模型注册表选择 runtime，统一会话缓存和续跑、MCP 与 hook 配置翻译、事件流格式和交接摘要。
3. **CLI runtime**：按模型路由运行 Claude Code、OpenAI Codex CLI、Cursor CLI 或 DeepSeek Harness。
4. **Grain 后端派发器**：接收飞书事件，创建秒级反馈与状态卡片，计算 thread/session 标识，控制 Redis 并发槽位和补发队列，并启动对应 GitHub Actions run。
5. **回执与恢复链路**：执行过程持续更新状态；临时错误可补发；永久失败会升级给人工；同一 thread 的后续消息复用既有会话。

Niuma 最有价值的部分不是“使用了哪些模型”，而是把一次 Agent 执行当成可追踪、可取消、可恢复的异步任务。

## 3. DeepAuto 与 Niuma 的边界差异

DeepAuto 的目标是面向团队多用户的通用 Agent 平台，除代码任务外，还要处理飞书文档、Base、日历、任务等资源。它不能直接复制 Niuma 的执行位置。

| 维度 | Niuma | DeepAuto 首期决策 |
| --- | --- | --- |
| 主入口 | GitHub 事件、飞书召唤 | 飞书与 GitHub 统一为 Invocation |
| 控制面 | Grain 后端 + GitHub workflow | DeepAuto Gateway、Worker、PostgreSQL、Redis |
| 代码执行 | GitHub Actions 中的 CLI runtime | GitHub Actions Executor，可复用 CLI runtime |
| 飞书短任务 | 主要由后端和专用能力处理 | Local Sandbox / Worker 执行，不绕 Actions |
| 任务真相 | 后端与 workflow 协作 | PostgreSQL 是唯一业务真源 |
| 会话模型 | 飞书 thread 映射 runtime session | Conversation + Conversation Key，执行器不得自行定义 |

因此，GitHub Actions 是 DeepAuto 的 **可选执行器**，不是身份、授权、审计、任务状态或用户会话的真源。

## 4. 推荐的执行器模型

### 4.1 ExecutorAdapter

Dispatcher 只依赖统一的执行器接口，不直接调用 GitHub Actions、Docker 或某个 CLI：

```text
ExecutorAdapter
├── start(job, executionContext) -> executionRef
├── requestCancel(executionRef)
├── query(executionRef) -> executionStatus
└── ingestCallback(callback) -> normalizedExecutionEvent
```

`executionContext` 由控制面生成，至少包含：

- `jobId`、`attemptId`、来源 `Invocation`、`conversationKey`；
- 调用者、工作区、资源归属和当次权限快照；
- 工具白名单、写入策略、模型路由和成本/时限预算；
- 回执锚点（飞书 thread、Issue、Pull Request 或评论）；
- 短期、任务绑定的凭证领取 claim，而不是长期 token。

### 4.2 GitHubActionsExecutor

仅用于有明确代码仓库上下文的任务：

- 克隆 allowlist 内仓库；
- 创建任务分支；
- 运行指定 CLI runtime、测试和静态检查；
- 推送提交、创建或更新 Pull Request；
- 上传执行日志、测试摘要和结构化终态事件。

它不得负责：

- 决定用户是否有权访问仓库；
- 保存长期飞书 OAuth token、主密钥或数据库连接串；
- 直接修改任务最终状态；
- 合并 Pull Request、部署生产、修改仓库设置；
- 对飞书、日历、文档等非代码任务进行默认执行。

### 4.3 LocalSandboxExecutor

用于低延迟、非代码或只读任务，例如：

- 读取已授权的飞书文档、Base、日历和任务；
- 汇总、问答、规划和无需仓库 checkout 的工具调用；
- 明确受限的小型写入操作。

这避免了每次飞书查询都启动 GitHub Actions，也避免把用户私有资源凭证扩散到 CI 环境。

## 5. CLI Harness 的职责

Harness 是执行器内部组件，不是业务控制面。无论未来接入 Codex、Claude Code、Cursor 还是其它 CLI，Harness 都必须统一以下能力：

1. **模型注册表**：模型名到 runtime、认证方式、最大时长、默认能力集的映射；未知模型拒绝执行。
2. **工作区准备**：仓库基线 SHA、任务 worktree、临时 Git 凭证、允许的环境变量和只读/读写挂载。
3. **能力装配**：MCP、CLI 配置、技能文件、工具白名单和网络规则；禁止按自然语言临时扩大能力。
4. **会话处理**：根据 `conversationKey` 恢复或创建 runtime session；跨 runtime 切换只传递经过裁剪的业务摘要，不能假设工具调用 ID 可兼容。
5. **事件归一**：把 runtime 原始流转换为标准事件，如 `started`、`progress`、`tool_started`、`tool_finished`、`artifact`、`completed`、`failed`。
6. **产物回收**：收集 diff、提交 SHA、测试命令和结果摘要，销毁临时目录、临时 token 和容器。

首期只接入 **一个** CLI runtime。多 runtime 是后续兼容能力，不是 MVP 前置条件。

## 6. 控制面必须保留的责任

### 6.1 统一任务状态机

PostgreSQL 必须持久化以下层次：

```text
Invocation
  → Job
    → Attempt
      → Execution
        → ToolExecution / Artifact / Delivery
```

首期状态至少包含：

```text
received → queued → running → waiting_confirmation
                         ├→ succeeded
                         ├→ failed
                         └→ canceled
```

状态转换只能由 DeepAuto 控制面确认。GitHub Actions 的 run 结果是证据来源之一，不是唯一真相。

### 6.2 幂等、并发与取消

- 每个来源事件同时有“投递 ID 去重”和“业务任务幂等键”两层保护；
- 同一 `conversationKey` 默认串行，避免 thread 内多个任务互相覆盖上下文和写入结果；
- 所有外部写入必须有可重复调用的幂等标识；
- 取消请求绑定到具体 `attemptId` 与 `executionRef`，不能误杀同一 thread 的后续任务；
- 已经发生推送、创建文档、创建任务或 Pull Request 时，禁止自动重跑整轮 Agent，只能根据已记录的副作用继续恢复或交给人工处理。

### 6.3 凭证与身份

控制面需要持有并加密保存长期凭证；执行器只能领取一次性、短期、任务绑定的最小权限凭证。

```text
DeepAuto 控制面签发 claim
  → GitHub Actions / Sandbox 回调 DeepAuto
  → DeepAuto 校验 job、attempt、调用者、资源和有效期
  → 返回最小权限短期凭证
```

不允许把以下内容放入 GitHub Actions secrets、workflow input、普通日志或模型 prompt：

- 飞书用户 access token / refresh token；
- 数据库连接串、主加密密钥；
- 不属于当前任务的 GitHub installation token；
- 未经脱敏的执行日志、用户私有资源正文。

## 7. 模型策略决策

当前 DeepAuto 文档定义“GPT 为主、DeepSeek 为备用”。采用 CLI Harness 前，必须明确下面两种路线中的一种：

### 路线 A：保留当前模型策略（推荐）

- 普通飞书任务由 AI SDK 调用 GPT，满足严格条件时切换 DeepSeek；
- 代码任务首期选择一个与该策略兼容的 runtime；
- CLI runtime 只承担代码执行和受控工具编排；
- 模型切换只发生在尚未执行任何外部工具、且失败可证明可重试时。

### 路线 B：全面采用 Niuma 式多 CLI runtime

- Codex、Claude Code、Cursor 等均成为可选执行内核；
- 需要额外建设模型注册、账号池、会话交接、成本归集、权限一致性和跨 runtime 评测；
- 成本和复杂度显著增加，不适合作为 DeepAuto MVP 的前置条件。

无论选择哪条路线，工具调用结果未知、已经创建外部资源、权限错误、用户取消和需要人工确认的计划，都禁止自动切换模型或从头重跑。

## 8. 进入代码前必须关闭的决策

以下问题未形成明确结论前，不开始 Gateway、Worker、GitHub App 或 Runner 的业务实现：

1. V1 的目标用户、允许的 3–5 类任务和明确不支持的任务是什么？
2. 首期唯一 CLI runtime 是什么？它对应哪个模型路由和认证方式？
3. 哪些任务进入 GitHub Actions，哪些必须由 Local Sandbox 执行？
4. `Conversation Key` 的精确生成规则、串行规则、追问规则和会话过期规则是什么？
5. Job、Attempt、Execution 的字段、状态转换、超时、重试和取消条件是什么？
6. 各 Lark/GitHub 工具的 `read`、`write`、`high-risk` 分级、确认语义和审计字段是什么？
7. 短期 claim 的签发者、受众、有效期、一次性使用规则和撤销方式是什么？
8. Runner 的镜像、网络、文件系统、资源上限、Git 凭证、日志脱敏和清理责任如何定义？
9. 每类失败如何通知用户、何时自动恢复、何时升级给人工？
10. V1 的验收矩阵是否覆盖私聊、群 @、重复投递、并发追问、权限拒绝、模型超时、执行器崩溃、已产生副作用后的恢复和取消？

## 9. 建议的准备阶段交付物

在 Phase 0 的代码骨架前，依次完成以下文档并经架构评审确认：

1. **产品范围与任务目录**：用户、任务类型、非目标、成功定义和人工介入边界。
2. **任务与会话状态机**：数据模型、幂等键、状态转换、重试、取消与回执协议。
3. **身份、授权与工具策略矩阵**：成员、工作区、资源、连接、工具与确认策略。
4. **Executor 与 Harness 契约**：接口、标准事件、Action callback、会话恢复和产物格式。
5. **Runner 隔离与凭证流规范**：网络、镜像、资源、临时凭证、清理和日志脱敏。
6. **模型路由与评测规范**：首期 runtime、可降级边界、成本预算、质量基线和失败分类。
7. **可观测性与验收矩阵**：结构化日志、审计、指标、告警、故障演练和端到端测试场景。

## 10. 实施顺序

当第 8 节决策全部关闭后，按以下顺序开始实现：

1. `contracts` 与数据库 schema：实现任务、审计、会话、授权和幂等数据模型；
2. Gateway：实现飞书单长连接、来源校验、秒级反馈和 Invocation 创建；
3. Worker：实现队列、会话锁、状态机、标准回执和失败处理；
4. Local Sandbox 的只读任务：先验证授权、审计和回执链路；
5. GitHub App 与 GitHubActionsExecutor：只实现 allowlist 仓库的代码任务；
6. 首个 CLI Harness：只接入一个 runtime，并以隔离 worktree、测试、分支和 Pull Request 交付验收；
7. 再评估多 runtime、内部控制台和高风险写入能力。

## 11. 验收门槛

在开始任何真实代码修改任务前，系统必须能证明：

- 重复飞书或 GitHub 事件不会创建重复 Job；
- 同一会话的执行不会并发写入；
- 用户能在原始 thread 或评论中看到已接收、执行中和终态；
- 执行器崩溃或 GitHub Actions 不可用时，任务不会静默丢失；
- 未授权调用者、未知仓库、未知工具和未知资源归属均被拒绝；
- 长期凭证不会出现在模型上下文、日志、workflow input 或产物中；
- 代码任务只能修改允许仓库的非默认分支，且以测试、提交和 Pull Request 为唯一交付形式；
- 已产生外部副作用的失败任务能够展示已知事实，而不是从头再执行一次。

满足以上门槛后，DeepAuto 才具备以 Niuma 的可靠性模式扩展代码 Agent 的基础，同时仍保持自身的多入口、多用户和多资源平台架构。

## 12. 任务一 · 本机 Codex Runner 验收

本机第一阶段按[本机 Gateway 与 GitHub Actions 回连](22-local-actions-gateway.md)准备角色文件、受限回环监听和固定 HTTPS 入口。测试与验证暂停期间不执行以下命令。真实派发及配置操作需单独授权。

`bun run codex:smoke submit <验收编号>` 在配置的测试工作区以 `INTERNAL` 来源写入 `Invocation`、`Job` 和入队 Outbox。模型收到固定的 `17 + 25` 合成题和本次验收编号，预期单行回答为 `42 | <验收编号>`。同一工作区、同一编号返回已有任务。Worker 用现有 GitHub App 向 `liaowenjie15/DeepAuto-Agent` 的 `main` 派发 `codex.yml`，输入为执行 ID 和五分钟领取凭证。

Gateway 通过独立 OIDC audience `deepauto-codex-smoke-v1` 校验 `codex.yml@refs/heads/main`。领取绑定 GitHub Run ID 和尝试次数。领到任务后，GitHub-hosted Runner 运行 Codex CLI 0.163.0，使用空工作目录、独立 `CODEX_HOME`、`--ephemeral` 和 `--sandbox read-only`。Codex 通过同一个 ngrok HTTPS 入口请求 Responses 代理。代理转发上游状态码、媒体类型和响应流，并根据执行记录生成合成题。Gateway 核对回答中的计算结果和编号，在消耗回调凭证的同一事务里将回答写入 `Execution.answerText` 并结算终态。

回调截止后，Worker 有五分钟查询绑定的 GitHub Run 尝试。届时仍未获得已确认的终态，Worker 将 Execution 记为本地 `TIMED_OUT`，将 Attempt 和 Job 记为 `FAILED`，消费回调凭证并释放会话占用。这个超时表示 DeepAuto 本地停止等待。已领取的工作流可以通过 `failureStage` 回调报告 `INSTALL_CLI`、`MODEL_SESSION`、`EXECUTE_CLI` 或 `VALIDATE_ANSWER`，数据库为各阶段保存对应的固定原因。

### 本机和 GitHub 配置

1. 经 PR 把 `codex.yml` 纳入目标仓库的 `main`。确认现有 GitHub App 安装覆盖该仓库，并有 Actions 读写权限。测试工作区须已有启用的仓库记录，GitHub Repository ID 为 `1423344804`。
2. 在使用测试数据库的本机配置中设置 `DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID`，使验收命令、Worker 和 Gateway 指向同一工作区。对同一个数据库应用 Prisma 迁移并生成客户端，再以仓库现有方式启动 Gateway 和 Worker。如分别启动服务，可用 `DEEPAUTO_ENV_FILE` 为两个进程指定不同配置文件。
3. 历史部署将整个主端口 `7681` 接到隧道。新方案将原生主监听留在 `127.0.0.1:7681`，仅转发专用监听 `127.0.0.1:7682`。原生主端口源码缺省 `3000`，Compose 宿主映射默认 `7681`。按手册显式配置并关闭流量检查。Gateway 和 GitHub Actions 仓库 Variable 同名为 `DEEPAUTO_CODEX_SMOKE_GATEWAY_URL`，只填已授权 HTTPS origin。Gateway 根据它生成 `/codex/proxy/v1` 的公开地址。
4. 在 Gateway 配置现有 `DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL`、`DEEPAUTO_CODEX_UPSTREAM_API_KEY`、`DEEPAUTO_CODEX_MODEL` 和 `DEEPAUTO_CODEX_SESSION_TOKEN_SECRET`。上游需支持 Responses SSE。Runner 用 Gateway 签发的短期模型凭证；模型 Key 从 Gateway 发送到上游。现有代码工作流继续使用其已有入口变量。

历史共用配置方式使用 `.env.local`。原生主路径按手册在授权非生产库确认目标、备份和迁移权限后使用 `.env.smoke.local`，已迁移则跳过。构建后用 `DEEPAUTO_ENV_FILE=.env.gateway.local bun --no-env-file apps/gateway/dist/main.js` 和 `DEEPAUTO_ENV_FILE=.env.worker.local bun --no-env-file apps/worker/dist/main.js` 分别启动。两进程和合成 CLI 使用同一专用实例，真实验收不得连接自动化测试库。

### 提交和查询

下列为原有快捷命令。使用分角色配置时按[手册第三节](22-local-actions-gateway.md#三合成验收与重启复验)显式指定烟测文件。一次授权只提交一次，后续仅查询。

```sh
reference="runner-$(openssl rand -hex 4)"
bun run codex:smoke submit "$reference"
bun run codex:smoke lookup "$reference"
bun run codex:smoke status <execution-id>
```

`submit` 返回数据库任务状态。Worker 创建执行后，`lookup` 返回 `executionId`。领取成功后，`status` 按同一个执行 ID 返回 GitHub Run 链接、尝试次数、验收编号和数据库状态。验收时确认 Run 标题为 `DeepAuto Codex smoke <execution-id>`，`jobStatus`、`attemptStatus`、`executionStatus` 均为 `COMPLETED`，`answerText` 与 `42 | $reference` 一致。

| 现象 | 排查入口 |
| --- | --- |
| Job 持续为 `QUEUED` | 查看 Worker、Redis 和数据库 Outbox。重复提交同一编号可以读回现有 Job。 |
| 有执行 ID，暂无 Run ID | 在仓库 Actions 按执行 ID 查找 Run 标题。核对 GitHub App 权限、`main` 上的工作流和 Runner 排队时间。 |
| Run 停在 `bootstrap` | 核对 ngrok 地址、Gateway 健康检查、OIDC 策略和领取凭证有效期。派发结果不明时，Worker 等待领取或过期结算。 |
| Run 停在 `MODEL_SESSION` 或 `EXECUTE_CLI` | 核对 Actions 与 Gateway 的 HTTPS origin、上游模型和 ngrok 转发。用模拟上游发送两段 SSE，确认代理保留 `text/event-stream` 且能在关闭上游前读到第一段。再跑真实 Codex 验收。 |
| Run 停在 `callback` | 按执行 ID 查数据库终态和回答。回调截止后，Worker 查询已绑定的 Run 尝试，持续不可查时按五分钟宽限结算本地超时。 |

每次新验收使用新编号。终态任务按原编号查询；GitHub 的手工 Re-run 不会取得这个执行的领取权限。

## 13. 任务二 · 飞书 Codex 问答试点

本节适用于旧版项目问答试点。管理员开启[内部飞书原生执行](23-unified-agent-execution.md#内部飞书原生执行)后，新普通消息按新策略处理，不受这里的试点问句限制。原生部署沿用[本机回连手册](22-local-actions-gateway.md)的受限监听。先完成合成验收，再按单独授权核对 H01。试点关闭时可检查通信配置，但不能据此判断新消息已准入。

本阶段只把与当前软件项目有关的纯文字技术问题交给 GitHub Actions。队列幂等原理等问题沿用无工具问答。项目接入飞书时如何使用 `docs +fetch` 一类问题可由[执行 Agent 查阅内置说明](23-unified-agent-execution.md#项目问答的执行-agentskill-与-mcp)。通用聊天、办公和代码开发保留各自的执行与授权范围。项目问答无法查看仓库内容、查询成员、读取飞书或执行写入。不得将 GitHub 托管 Runner 用于与仓库项目无关的通用办公任务。

Gateway 核对试点成员、群 @ 或本人私聊，把分诊资格绑定到首次受理的消息。Worker 复用已授权的 Responses 上游进行两步低推理开销分诊，只提供 `react` 和 `dispatch`。分诊只看本条文字及聊天和消息类型，不加载历史、附件、资源或业务工具。它可以建议 Codex 和思考强度，不能指定仓库、模型地址、权限或回复对象。服务端独立复核后再入队。重投、失败和运行中补充的语义见[问答准入与分诊](23-unified-agent-execution.md#飞书项目问答的准入与分诊)。

表情表示已收到，表情结果不明时不补发。状态卡只在入队后显示「已排队」，随后根据可信运行状态更新为「运行中」和终态。领取和完成相隔很短时可从已排队直接到终态。原线程或私聊的最终回复与状态卡独立领取，发送结果不明时记为 `UNKNOWN`。

两个问答工作流按[各自的受信身份](22-local-actions-gateway.md#选择实例和端口)领取任务。派发仅携带执行 ID 和一次性凭证。Gateway 绑定工作流、仓库、分支、Run ID 和首次尝试，按这个执行提供 Responses SSE。工具型 Agent 的原题仅在模型代理处组装。Runner 以只读沙箱和临时会话运行 Codex，将回答通过受控回调写入 `Execution.answerText`。Actions 日志仅保留固定阶段信息。已绑定执行错过回调时沿用任务一的五分钟对账宽限。

### 本机配置

1. 将新工作流经 PR 纳入目标仓库的 `main` 后，沿用任务一的 GitHub App 安装、上游 Responses 配置和 HTTPS Gateway 回连。将同一个 HTTPS origin 填入 Gateway 和 Worker 的 `DEEPAUTO_CODEX_FEISHU_GATEWAY_URL`，并设置同名 GitHub Actions 仓库 Variable。地址省略路径。使用 ngrok 时沿用 `--inspect=false`。
2. 为 Gateway 和 Worker 配置同一飞书应用、租户、工作区和数据库，按顺序应用分诊绑定与 `20261230090000_feishu_agent_supplements` 增量迁移并生成 Prisma 客户端。后者只让新能力复用补充轮次约束，不回填旧任务。Gateway 部署需包含同版飞书 Skill，上游需支持 Responses 工具调用。工作区需要启用目标仓库。飞书应用需有表情、回复消息和更新机器人已发送卡片的权限。
3. 按[本机回连手册](22-local-actions-gateway.md#按角色配置)设置成员、准入群和可选的问句限制。Worker 的模型必须支持 Responses 的指定工具调用，Gateway 使用的模型须支持低、中、高三档思考强度。两者可使用各自已经授权的模型配置。新的分诊不向原有表情分类服务发送自然语言正文。
4. 先暂停试点并排空旧 Worker，升级数据库和两端程序后再启用。只运行回执服务的 Worker 无法分诊。关闭试点仅停止新增准入。回滚前先核对待分诊消息和已派发任务，避免旧 Worker 抢占尚未完成分诊的普通消息。保留增量字段与原有审计。

### 试点验收

在另行授权的真实验收窗口，用试点成员在群里 @ 核动力牛马，或在私聊中发送项目技术问题。检查原会话收到一次表情、一张持续更新的状态卡，以及终态后的回答。在库内使用飞书原消息 ID 查询执行记录，按能力对应的完整标题在仓库 Actions 中查找同一个 Run。以下查询仅显示本地关联和交付状态。

```sql
SELECT m."kind", j."capabilityId", m."acknowledgement", m."codexCardStage",
       m."codexCardDelivery", m."finalReply", j."status" AS "jobStatus",
       a."status" AS "attemptStatus", e."status" AS "executionStatus",
       e."id" AS "executionId", e."externalRunId", e."externalRunAttempt",
       refs.lookups, refs.continuations,
       refs.native_reads, refs.native_returns, refs.native_model_requests,
       e."answerText" IS NOT NULL AS "hasAnswer"
FROM "LarkMessage" m
JOIN "Invocation" i ON i."id" = m."invocationId"
JOIN "Job" j ON j."invocationId" = i."id"
LEFT JOIN "JobAttempt" a ON a."jobId" = j."id" AND a."number" = j."currentAttemptNumber"
LEFT JOIN "Execution" e ON e."attemptId" = a."id"
LEFT JOIN LATERAL (
  SELECT count(*) FILTER (WHERE audit.action = 'lark.codex_agent_tool') AS lookups,
         count(*) FILTER (WHERE audit.action = 'lark.codex_agent_continued') AS continuations,
         count(*) FILTER (WHERE audit.action = 'lark.native.read_finished') AS native_reads,
         count(*) FILTER (WHERE audit.action = 'lark.native.read_finished'
                          AND audit.metadata->>'outcome' = 'RETURNED') AS native_returns,
         count(*) FILTER (WHERE audit.action = 'lark.native.model') AS native_model_requests
  FROM "AuditEvent" audit
  WHERE audit."workspaceId" = i."workspaceId" AND audit."jobId" = j.id
    AND audit."attemptId" = a.id
    AND (audit.metadata->>'executionId' = e.id OR j."capabilityId" = 'codex.feishu-native.v1')
) refs ON true
WHERE i."workspaceId" = :'workspace_id'
  AND m."appId" = :'app_id'
  AND m."tenantKey" = :'tenant_key'
  AND m."messageId" = :'message_id'
  AND m."kind" = 'CODEX_FEISHU_QA';
```

在本机 `psql` 会话用 `\set` 为这四个变量赋值。成功时检查 Job、Attempt 和 Execution 为 `COMPLETED`，`externalRunAttempt` 为 `1`，以及 `finalReply` 为 `SENT`。在同一线程内先后独立提问，核对不同执行 ID 和串行领取。已开放补充窗口时，明确回复的补充按原任务核对。验证开关关闭时，可对同一消息 ID 做重投，原任务和原会话回执应保持唯一。

按 `capabilityId` 区分执行路径。旧版两种问答成功后 `hasAnswer` 为真。旧 Agent 的 `lookups` 是已登记的工具结果数，包含资料不可用的结果。`continuations` 是对应结果通过核对、获准发送给模型的次数。

原生飞书执行的 `hasAnswer` 必须为假。核对 `native_reads` 和 `native_returns` 区分已结算的 CLI 读取和正常返回数。只读 Skill、只查帮助或直接回答时，这两项都能为零。`native_model_requests` 仅表示获准请求的次数，不能单独证明上游已收到工具结果或答案正确。查询只覆盖已创建 Job 的问答，查无记录时先从准入、分诊及运行中补充排查。

## 14. 任务三 · 飞书办公试点

办公与问答共用 `DEEPAUTO_CODEX_FEISHU_GATEWAY_URL`。按[本机回连手册](22-local-actions-gateway.md)一起评估域名切换、排空与回滚。仅已配置办公时，受限监听才转交工具路径给原运行时，保留 230 秒空闲超时和原授权。已有全容器部署继续沿用其网络配置。

办公消息使用 `CODEX_FEISHU_OFFICE`、`codex.feishu-office.v1` 和 `deepauto-feishu-office.yml`。Gateway 按成员、群聊或私聊及完整测试文本准入，并将当时的请求和目标配置哈希与消息一起落库。现有消息 ID、Job Outbox 和会话锁用于去重、入队及同线程串行。Worker 负责表情、状态卡和写入回执。

公开 Actions 只接收执行 ID 和一次性领取凭证。工作流固定为 `liaowenjie15/DeepAuto-Agent` 的 `main` 首次运行，使用本次工作流提交中的 Runner 与 27 个 `lark-*` Skill。Runner 保留相对目录，启动时检查入口和本地链接，使用 Codex CLI 0.163.0 和按 SHA-256 校验的 lark-cli 1.0.98。Runner 本地工具可读 Skill、查命令帮助并向 Gateway 提交参数数组。Gateway 将请求绑定仓库、工作流、OIDC Run 和 DeepAuto Attempt，只执行该测试请求获准的命令与参数。

Gateway 通过 lark-cli 调用 Docx 的纯文本接口。获准的共享人工测试正文通过本次 Runner 的 MCP 工具返回，原 Codex 执行将工具结果带入 Responses 续轮，并由 Gateway 把最终回答发回原会话。私聊 OAuth 正文由 Gateway 在内存中交给配置模型生成当前回复。两条读取路径的正文均限制为 24 KiB，审计失败、身份变化或超限都会结束读取。读取正文和最终回复只用内存传递。公开 Actions 只输出固定阶段信息，Codex 使用临时会话。Gateway 需要在同一实例处理该轮工具与回调，HTTPS 转发为办公工具请求预留至少 230 秒。进程中断时，Worker 按现有超时规则收尾。

Codex 通过办公 MCP 命名空间调用 `read_skill`、`cli_help` 和 `lark_cli`。Runner 仅对这三个工具启用无人值守调用，Gateway 继续核对飞书身份、资源和写入权限。共享文档续轮按完整正文核对 SHA-256，Codex 的耗时提示不计入正文。

Gateway 在领取实际操作前校验命令，允许 Codex 纠正参数。本轮三次不匹配后关闭办公工具。领取后沿用持久化写入去重，提供方结果不明时须核对原资源。

### 本机配置

1. 新工作流随代码经 PR 进入 `main` 后，沿用任务二的 HTTPS origin、GitHub App、上游模型、工作区和仓库配置。Gateway、Worker 和 Actions 仓库 Variable 都使用 `DEEPAUTO_CODEX_FEISHU_GATEWAY_URL`。使用 ngrok 时关闭流量检查。在已加载本机数据库配置的终端运行 `bun run --cwd packages/db migrate:deploy`，应用 `20261215020000_codex_feishu_office`。运行 `bun run db:generate` 生成 Prisma 客户端，再启动新版 Gateway 和 Worker。
2. 在 Gateway 机器安装 lark-cli 1.0.98，在单独目录初始化与接收消息的飞书应用匹配的 Bot profile。该 profile 不登录用户。在 `LARK_CODEX_OFFICE_CLI_PATH` 填原生二进制绝对路径，`LARK_CODEX_OFFICE_CLI_CONFIG_DIR` 填受限配置目录绝对路径，`LARK_CODEX_OFFICE_CLI_PROFILE` 填 profile 名。Gateway 使用数据库中已绑定的 OAuth 权限，Runner 只需现有的 OIDC 设置。用 Compose 运行 Gateway 时，通过本机 override 挂载与容器系统、架构相符的原生二进制和受限配置目录，三个 CLI 设置使用容器内部路径。
3. 沿用 `LARK_CODEX_PILOT_MEMBER_ID` 与 `LARK_CODEX_PILOT_CHAT_ID`。在 Gateway 本机将 `LARK_CODEX_OFFICE_REQUESTS` 配为 1 至 20 条互异的 JSON 对象，`text` 是去掉群聊开头 @ 后的规范化原文。具体目标、标题、人工测试正文、正文格式和字段名都要事先确定。创建请求填写 `format: "markdown"` 和 `content`，正文可用纯文字、标题和列表，最多 1,000 个字符。旧的仅标题创建配置需补齐这两项。`read` 文案需要带上唯一的完整 Docx 链接，`identity: "user"` 只在私聊准入。`fieldEditorsVerified: true` 由管理员检查专用测试表的结构管理权限后填写。源仓库和 Actions 配置只使用示例占位符。
4. 在试点成员私聊发送 `/office-authorize` 可更新办公 OAuth 授权，完成后回原会话重发请求。确认权限和配置后，在 Gateway 启用 `LARK_CODEX_OFFICE_ENABLED=true`。该开关独立于问答开关。

示例配置中的链接、标识和数据均为占位符。

```json
[
  { "operation": "read", "text": "请总结 https://sandbox.example.feishu.cn/docx/DemoShared01", "url": "https://sandbox.example.feishu.cn/docx/DemoShared01", "identity": "bot" },
  { "operation": "read", "text": "请总结 https://sandbox.example.feishu.cn/docx/DemoPrivate01", "url": "https://sandbox.example.feishu.cn/docx/DemoPrivate01", "identity": "user" },
  { "operation": "create", "text": "请在试点目录创建《办公验收》并申请转让给我", "folderToken": "DemoFolder01", "title": "办公验收", "format": "markdown", "content": "## 验收记录\n\n- 这是一条人工测试记录。" },
  { "operation": "field", "text": "请在试点表新增文本字段「办公验收」", "appToken": "DemoAppToken01", "tableId": "tblDemo01", "name": "办公验收", "fieldEditorsVerified": true }
]
```

### 验收与恢复

- 用群 @ 读取共享测试文档，再用私聊读取仅召唤者能访问的测试文档。两条回复各回原会话。共享文档使用一条消息中未给出的人工事实，核对原 Codex 执行根据 CLI 工具结果回答。用错误成员、非试点群或私读请求在群里重试，均无法启动办公读取。查 Actions 时只预期固定阶段状态。
- 创建测试文档后，从回执链接打开文档，核对配置中的标题与正文。再核对回执里的接收人及 Bot 的完整访问权限说明。发起人在同一线程或私聊发送回执里的 `/office-confirm` 命令。确认有效期为 30 分钟，群聊需在原线程 @ 机器人。其他成员、其他话题和重复确认无法再执行。确认过期或飞书明确拒绝时，原发起人在原会话使用 `/office-reconfirm` 和旧确认码，为同一文档取得新的确认。提供方结果待核对时，沿原链接检查实际所有权。
- 在指定测试表新增一个文本字段，核对回执 ID、字段名和类型。再次发出同一请求可读回已存在的同名文本字段。已存在不同类型字段时应返回冲突。如果 CLI 写入缺少可验证回执，查表结构和 `LarkToolOperation` 的 `UNKNOWN` 状态。
- 按上一节查询将飞书原消息 ID 关联 `LarkMessage`、`Job`、`JobAttempt` 和 `Execution`。办公 Run 标题为 `DeepAuto Feishu Office <execution-id>`。用 `LarkToolOperation.invocationId` 检查 CLAIMED、SUCCEEDED、UNKNOWN 或 REJECTED，用 `LarkWriteConfirmation.officeOperationId` 查转让是否消费及结果。只查询标识、时间和状态，保持正文和凭据字段在诊断输出之外。
- 常规回滚先停止发送试点文案，等待已领取任务和待确认转让收尾后关闭 `LARK_CODEX_OFFICE_ENABLED`。关闭后 Gateway 拒绝新的办公领取和转让确认，现有回执和超时对账继续处理。保留 `LARK_CODEX_OFFICE_REQUESTS`，让旧试点文案继续保留在办公路由，避免命中旧的 Base 写入入口。数据库迁移为增量添加，回滚应用时保留历史审计和迁移。遇到待核对的外部写入时先查实际飞书资源。
