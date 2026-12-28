# 飞书 → GitHub OAuth → Codex PR 自动化设计（第一期）

> 自动化默认关闭。飞书群内明确要求开发、且首次受理时已固定目标的链接任务接入统一代码执行，见第 6.3 节。原有排队记录、纯评审和 GitHub 评论维持各自的处理方式。下方分期与历史验证记录不代表已上线。

## 1. 背景与目标

DeepAuto 通过 GitHub Actions 运行 Codex 代码任务和 PR 审查。飞书入口将成员身份、OAuth 绑定与实时仓库权限关联起来，具体操作仍受每类任务的授权范围限制。

第一期的目标是在**指定飞书群**中让有权成员通过自然语言请求 DeepAuto 对 **DeepAuto 自身 GitHub 仓库**完成以下事情：

- 审查已有 Pull Request；
- 发表 Markdown 总评和 inline comment；
- 根据任务修改代码、运行已定义检查、commit 并 push 到已授权 PR 的 head 分支；
- 为新需求从仓库默认分支创建工作分支并创建新的 PR；
- 根据审查和执行结果提交 `APPROVE`、`REQUEST_CHANGES` 或普通评论；
- 将满足现有 branch protection、CI 和人工审核条件的 PR 标记为“可合并”；
- 在飞书卡片/消息中返回绑定、排队、执行、失败和交付结果。

模型、Runner 和工作流不得合并 PR。用户可在 GitHub 操作，也可按第 6.1 节在原飞书卡片主动发起一次受控合并。

## 2. 已确认的决策

| 项目 | 已确认决策 |
| --- | --- |
| 首批仓库范围 | 仅接入 DeepAuto 自身 GitHub 仓库。 |
| 飞书入口 | 原群聊 GitHub 自动化继续要求指定群、明确提及与唯一目标链接。文档评论独立准入，见第 6.2 节。 |
| GitHub PR 评论入口 | 与飞书同等支持。任何对 DeepAuto 仓库拥有实时 `write`、`maintain` 或 `admin` 权限的 GitHub 评论者，可在该仓库 PR 的普通评论或代码行级 inline 评论中 `@deepauto` 发起自然语言任务；GitHub webhook 认证的 actor 身份是该入口的授权主体，不要求先绑定飞书。若该 GitHub 用户已绑定飞书，只额外同步结果。 |
| 已有 PR 请求 | 飞书：`@核动力牛马 <PR URL> <自然语言请求>`。GitHub PR 评论：`@deepauto <自然语言请求>`（当前 PR 由已验签 webhook 上下文定位，无需重复粘贴 URL）。 |
| 新 PR 请求 | 飞书：`@核动力牛马 <Repository URL> <自然语言任务>`；以目标仓库默认分支为 base branch。GitHub PR 评论入口不创建脱离当前 PR 上下文的新 PR 请求。 |
| 指令形式 | 自然语言优先；不要求用户记忆大量固定命令。资源 URL 是唯一定位操作对象所必需的上下文，不是命令语法。 |
| 授权模型 | 飞书用户点击卡片完成 GitHub OAuth 绑定；OAuth authorize 请求不附加额外 scope，仅获取稳定 GitHub numeric user ID/login 用于绑定。每次实际执行前由 DeepAuto Bot/受控服务身份重新验证该 GitHub 用户当前仍拥有目标仓库的 `write`、`maintain` 或 `admin` 权限。 |
| 身份分工 | GitHub OAuth 用户用于身份绑定和权限证明；DeepAuto GitHub Bot 机器账号用于真正的 `gh`、review、comment、commit、push、建 PR 等写操作。 |
| Bot 审查资格 | DeepAuto 专用 Bot 是合格审核身份；仅审查他人提交时可按结果 `APPROVE` 或 `REQUEST_CHANGES`。 |
| Bot 修改后的门禁 | Bot 对当前 head 推送新 commit 后，不得以自己的 review 满足该最新提交所需的独立审核；需要另一合格身份审核。 |
| 审查事件 | Agent 根据任务与证据自行选择 `APPROVE`、`REQUEST_CHANGES` 或 `COMMENT`。证据不完整、检查失败、执行失败或审查覆盖不足时只能 `COMMENT`。 |
| Git 历史操作 | 允许 rebase；普通 force push 禁止。仅能对当前已授权 PR 的 head 分支使用 `git push --force-with-lease origin <authorized-head-branch>`。 |
| 合并 | 真人点击原卡片才可发起一次 Squash，严格遵守 GitHub 门禁。 |
| 新建 PR | 允许。PR 由 DeepAuto Bot 身份创建，base 为目标仓库默认分支。 |
| 执行能力目标 | Codex 在已授权执行中可以使用 bash、git 与已认证的 `gh`，并可写文件、评论、审查、commit、push 与创建 PR。 |

## 3. 当前实现盘点与目标差异

### 3.1 当前已具备的基础

当前代码并不是 Worker 本机直接运行 Codex CLI，而是下列链路：

```text
DeepAuto Worker
  → GitHub Actions workflow_dispatch
  → GitHub Actions 隔离容器
  → codex exec
  → 后置检查与回调
  → Workflow 使用 GitHub 权限创建交付 PR
```

具体地：

- `.github/workflows/deepauto-execute.yml` 在容器中执行 `codex exec --ephemeral --sandbox workspace-write`；
- Codex 执行时会移除 `GH_TOKEN`、`GITHUB_TOKEN`，因此当前模型进程不能直接调用 `gh`、push 或发布 review；
- Codex 结束后，Workflow 的独立交付步骤才负责 commit、push 和 `gh pr create`；
- `apps/worker` 通过 `GitHubActionsExecutor`、`GitHubActionsReviewExecutor` 触发 `deepauto-execute.yml` 与 `deepauto-review.yml`；
- PR review Workflow 安装 Codex CLI，并通过 `.github/scripts/pr-review-runner.mjs` 执行固定 PR diff 的审查；
- 默认交付到新 PR。只有明确绑定已有 PR 的受控入口才可更新原分支。

### 3.2 第一期开启后应达到的形态

```text
指定飞书群中的 @核动力牛马 消息
  → 规范化消息、去重、群白名单与 @提及校验
  → 识别 PR URL 或 Repository URL + 自然语言任务
  → 检查飞书用户是否已绑定 GitHub OAuth
  ├─ 未绑定：返回一次性 OAuth 授权卡片
  └─ 已绑定：实时查询其对 DeepAuto 仓库的写权限
       ├─ 无权限/权限查询异常：拒绝且不创建执行
       └─ 有权限：创建不可变的授权快照与 Execution
            → Worker 路由（Review / Change / CI Fix / New PR）
            → 隔离 worktree / 固定 base-head SHA
            → Codex CLI + DeepAuto Bot GitHub 操作能力
            → 检查、审查事件、commit/push/创建 PR
            → GitHub 与飞书回执、审计和可恢复状态
```

第一期推荐继续沿用 **Worker → GitHub Actions → Codex CLI** 的执行架构，而不是把 `codex` 长期运行进 Gateway 或 Worker 主服务。需要扩展的不是“是否接入 Codex CLI”，而是 GitHub OAuth 绑定、授权快照、目标 PR head worktree、Bot 写操作与飞书反馈。

## 4. 用户交互与状态流

### 4.1 已有 PR

```text
用户：@核动力牛马 <PR URL> 审查这个 PR；有阻塞问题就指出
系统：验证群、飞书成员、OAuth 绑定和仓库写权限
Bot：读取固定 base/head、执行审查、发布 review/inline comments
系统：在飞书回写“已审查 / 请求修改 / 需要人工处理”
```

```text
用户：@核动力牛马 <PR URL> 修一下 CI，并直接提交到原分支
系统：同上，另冻结 PR number、repository ID、head ref、head SHA
Bot：在隔离 worktree 修改、检查、commit、push 到该授权 head ref
系统：Bot 不对自己的最新提交批准；回写“已推送，等待另一合格审核身份”
```

### 4.2 新建 PR

```text
用户：@核动力牛马 <Repository URL> 为登录页增加密码显示切换，创建 PR
系统：验证 OAuth 身份与 write 权限，解析仓库默认分支及其固定 SHA
Bot：创建专用工作分支，在隔离 worktree 完成任务、检查、commit、push、创建 PR
系统：回写 PR URL、检查摘要和待人工审核状态
```

### 4.4 GitHub PR 评论 `@deepauto` 入口

GitHub PR 评论与飞书消息是**同等级的任务入口**，但身份来源不同：飞书入口以已绑定的飞书用户和其 GitHub OAuth identity 证明请求者身份；GitHub 入口以已验签 webhook 中的 GitHub actor numeric user ID 证明请求者身份。两条入口最终都必须转换为同一份受控 Invocation、授权快照、Execution 与审计记录。

支持的交互包括：

```text
@deepauto review
@deepauto 修一下 CI，并直接提交到当前 PR 分支
@deepauto 根据上面的反馈修复空指针，运行相关测试后 push
```

1. Gateway 验证 `x-hub-signature-256`，只接受受支持的创建类评论事件；忽略 Bot 自己的评论、带 `<!-- deepauto-receipt -->` marker 的回执、空指令和重复 delivery/comment；
2. 对普通 PR conversation comment 使用 `issue_comment`；对代码行级 inline comment 使用 `pull_request_review_comment`；`pull_request_review` 只用于读取已提交 review 状态，不作为自然语言任务唤醒入口；
3. 从 webhook 已验证的 repository ID、PR number、comment ID、actor numeric user ID 和评论上下文创建 invocation；不信任 comment body 中声明的用户名、仓库或分支；
4. 实时查询 actor 对 DeepAuto 仓库的 `write`、`maintain` 或 `admin` 权限，失败、缺失或权限不足均不创建写入任务；
5. inline 任务还冻结 path、行/side、评论关联 commit SHA 与当前 PR head SHA；上下文漂移时标记 stale，不把旧评论静默应用到新提交；
6. 飞书与 GitHub 对同一个 PR/head 的请求使用同一 repository/PR 串行键，防止两个入口并发修改同一 head；
7. 结果始终回写 GitHub；只有 actor 已有有效飞书绑定时才同步飞书，不因 GitHub 入口补建或扩大飞书授权。

当前代码已具备 `issue_comment` 的基础 webhook 入口和 `@deepauto review` 专用路由；第一期需要将其收敛进上述统一授权模型，并新增 `pull_request_review_comment` 支持。现有 webhook 接受不代表已获得本设计中的 push、review 或 OAuth 实时授权能力。

### 4.3 GitHub OAuth 绑定卡片

1. 用户在指定群内发起符合入口条件的任务；
2. 发现没有有效绑定时，DeepAuto 向**当前飞书用户**发送包含短时、一次性 state 的授权卡片；
3. 用户点击卡片并在浏览器完成 GitHub OAuth；
4. callback 必须校验 state、飞书用户、过期时间、一次性消费与 OAuth 响应；
5. 成功后保存飞书 open ID 与稳定 GitHub numeric user ID 的绑定，更新原卡片或发送成功回执；
6. 系统重新从原始消息开始执行授权校验，不能把 callback 结果当作已完成写入；
7. 绑定、权限撤销、重新绑定或身份不匹配均应让旧授权失效。

## 5. 授权、凭据与审计设计

### 5.1 授权判定顺序

所有写操作都必须按下列顺序 fail closed：

1. 验证飞书事件、消息去重、指定群白名单和 `@核动力牛马` 提及；
2. 将飞书 sender open ID 映射到 active workspace member；
3. 解析消息中的唯一 PR URL，或唯一 Repository URL；存在歧义时拒绝；
4. 查询飞书用户与 GitHub OAuth 用户的有效绑定；
5. 使用可信 GitHub 服务身份验证该绑定用户对 DeepAuto 仓库的实时权限；
6. 冻结 repository ID、请求者 GitHub user ID、PR/base/head ref 和 SHA、允许操作、策略版本与时间；
7. Worker 与执行器只使用该不可变快照；任何 base/head 漂移均重新校验或标记为 stale；
8. GitHub 写操作再次核对当前仓库、当前 PR、当前 head 与授权快照匹配。

不得以飞书昵称、文本中的 GitHub 用户名、调用方提供的内部 ID 或旧的权限缓存作为写入授权。

### 5.2 OAuth 最小权限（已确认）

GitHub OAuth 只用于身份绑定，授权请求不声明额外 scope。callback 仅以 GitHub numeric user ID 和 login 建立绑定；目标仓库的实时协作者权限由 DeepAuto Bot/受控服务身份查询。OAuth 用户 token 不承担 `push`、review、merge 或任何执行操作。

无论最终 OAuth scope 如何：

- 原始 OAuth token、Bot token、GitHub App private key、OIDC token 与 callback 原文不得出现在模型 prompt、普通日志、飞书消息、PR 评论或审计摘要中；
- token 必须加密保存、可撤销、可轮换；
- Codex 可获得“已认证 `gh` 的操作能力”，但系统不得将凭据值作为文本注入 prompt 或输出；
- 任务结束后清理 worktree、短时会话和临时凭据；
- 授权判断、操作意图、提交 SHA、PR URL、review ID、执行状态与安全摘要应可审计。

### 5.3 规则层变更前提

禁止直接写默认分支、由 Agent 合并、变更安全设置或暴露凭据。第 6.1 节的人工操作由独立 Worker 处理。

在实现 Bot 的高权限 GitHub 能力前，应单独、可审查地更新相应 prompt layer、能力策略、运行时 allowlist 与测试。即使后续业务允许 Bot 执行更高权限动作，也不得允许凭据原文泄露到模型输出、普通日志或用户可见评论。

## 6. Review、提交与合并门禁

| 场景 | 允许的 GitHub 事件 | 结果 |
| --- | --- | --- |
| 用户提交的 PR，Bot 仅完成审查且证据充分 | `APPROVE` | Bot 可作为合格审核者。 |
| 发现阻塞缺陷 | `REQUEST_CHANGES` 与必要 inline comment | PR 不应被标记可合并。 |
| 仅建议、证据不足、审查覆盖不完整或检查失败 | `COMMENT` | 不得批准。 |
| Bot 修改并 push 到 PR head | `COMMENT`、状态回执 | Bot 不得用自身批准满足最新提交的独立审核。 |
| Bot 创建的新 PR | 评论、状态回执 | 等待另一合格审核身份和 required checks。 |
| 所有 GitHub 门禁满足 | 对已关联任务发送飞书卡片 | 等待真人发起合并。 |
| 只有 Owner 与 Bot | GitHub 页面人工 bypass | 仅 Owner/Admin 可执行；Bot 不可 bypass。 |

“可合并”只代表检查时刻的结论，GitHub 最终决定能否合并。

### 6.1 飞书真人点击合并

只有新准入、完成交付且能确定同仓 PR 和提交的飞书代码任务才自动关联评审。已发布的评审必须完整且无阻塞项。独立 CI、必要审核、冲突、分支保护与 Squash 能力都要在发卡和执行时复核。仅有执行器自检、已发布但未完成的评审、缺失的检查、无法核实的分支规则都不能放行。GitHub App 只按单仓申请操作所需权限，读取经典分支保护需要只读管理权限。受限推送、要求合并队列或无法判断点击者是否获准的规则转交 GitHub 人工处理。不要为发卡关闭保护或配置绕过。

负责人是协作约定。优先采用管理员指定的真人负责人，周期任务使用指定审阅人。明确提出产品交互、文案、默认状态等改法的本人优先于任务负责人、模块负责人和工作区兜底。修复、后端、重构、文档等跳过提出人。只报问题或转述需求不等于提出改法。使用已授权管理员维护的工作区映射，允许只配置兜底。缺人、身份无效或模块归属冲突时不发按钮。不得将 PR 正文中的自报身份作为授权。原话题看不到负责人时另发私聊，所有位置共用一次受理，卡片七天失效。

以实际点击者的活跃成员身份、当前 OAuth 绑定和实时仓库权限做决定。发起者、负责人、点击者可以不同。卡片只批准所示版本的一次 Squash 和附带的条件清理，不批准未来提交。回调只返回受理信息。合并响应不确定时只查询，不补发。只有确认本次合并成功，才允许在同仓源分支未受保护、无其他开放 PR 依赖且 SHA 仍精确匹配时尝试删除。无法证明归属或清理失败均保留合并结论，投递与更新结果各自记录。

### 6.2 评论触发代码任务

[评论读取边界](./02-feishu-permission-scopes.md#41-文档评论与卡片回调)同样适用于代码任务。明确的仓库或 PR 链接锁定目标。未指定时自动采用唯一启用仓库，多个仓库时在原私聊话题澄清，没有仓库或目标冲突时拒绝。多仓部署须维护仓库全名，分别绑定该仓库的 Worker、执行队列和 OIDC 信任策略。其他 Worker 不得代为执行。

只有当前作者能在原话题确认加密保存的派生计划。计划、原条目、身份绑定、仓库、基准或 PR head 发生变化就停止。交付前再次核对真人写权限，已有 PR 仅允许同仓非保护源分支，使用预期 SHA 限定推送。执行任务、AI 评审和真人合并是三个独立结果，任何一个都不能代替后一个的授权。

### 6.3 飞书群聊链接开发

允许群内明确 @ 并提出开发要求时，仓库链接用于新建 PR，单条 PR 链接用于更新原 PR。只读咨询、单纯评审和评论不获得开发权限。首次受理固定仓库和默认分支提交，已有 PR 还须固定编号、源分支和 head SHA。只允许以默认分支为目标的同仓开放 PR，源分支须非默认且未受保护。历史记录不能因重投取得执行权限。

发起人和每位补充者都须是活跃的操作员或管理员，持有各自当前有效的 GitHub OAuth 绑定和该仓库的实时写权限。补充沿用[统一执行的归属与关窗规则](./23-unified-agent-execution.md#飞书代码开发的运行中补充)，不能改变目标、替代确认或获得取消权。

两条路径在推送前都要求完成变更检查，检查明确失败、必要测试缺失或未完成测试评估时停止推送，飞书只给脱敏原因。交付前再次核对授权、目标和已检查的变更，更新原 PR 还须使用固定 head SHA 作为推送条件。一次交付结果不明时只核对，禁止重推。这类链接任务不自动创建合并卡片。

## 7. 拟改动的文件与职责

下表是实施时的**拟改动范围**，不是本轮已经发生的代码修改。开始每个阶段前必须重新核对当前工作区，避免覆盖已有未提交工作。

| 区域 | 拟修改/新增文件 | 主要职责 |
| --- | --- | --- |
| 设计文档 | `docs/21-feishu-github-oauth-codex-pr-automation-design.md` | 本文；记录决策、阶段与验收。 |
| 全局治理 | `AGENTS.md`、`.deepauto/prompt-layers.json`，以及适用的嵌套 `AGENTS.md` | 在独立审查中将已确认的运行能力写成明确、可测试的边界；保持不泄露凭据和对象绑定规则。 |
| Gateway 配置 | `.env.example`、`apps/gateway/src/gateway-bootstrap.ts` | 增加 GitHub OAuth、callback、允许飞书群、Bot 身份、仓库 allowlist 和固定 callback 的配置校验；正式环境只允许公开 HTTPS，受控本机联调才允许固定 loopback；不记录 secrets。 |
| Gateway HTTP 与 OAuth | `apps/gateway/src/app.ts`、新增 GitHub OAuth route/state 模块及测试 | 生成 OAuth 卡片链接，消费 callback state，完成绑定/撤销，返回不泄露内部 ID 的飞书回执。 |
| 飞书消息入口 | `apps/gateway/src/lark-ingress.ts`、相关 ingress/runtime 测试 | 限定群、@提及、去重；识别 PR URL 或 Repository URL；把普通自然语言请求标准化为受控 invocation。 |
| 契约 | `packages/contracts/src/*`、`packages/contracts/src/index.ts` | 定义 GitHub 绑定、授权快照、操作类型、PR target、review event、执行结果与安全审计的 schema。 |
| 数据模型 | `packages/db/prisma/schema.prisma`、新 migration、`packages/db/src/*` | 持久化 OAuth identity binding、一次性 state、授权快照、GitHub 操作请求、PR target、审查/发布状态、幂等与审计事实。 |
| GitHub 集成 | `packages/github/src/*`、`packages/github/src/index.ts` | GitHub OAuth client、用户身份查询、实时仓库权限校验、PR/head/base 解析、branch protection/required checks 读取、Bot review/comment/push/PR 操作。 |
| Worker 路由 | `apps/worker/src/lark-chat-agent.ts`、`lark-chat-runtime.ts`、`worker-bootstrap.ts` 及测试 | 把已授权飞书请求变成 durable execution；按 Review / Change / CI Fix / New PR 路由；发布飞书状态与结果。 |
| 执行器 | `packages/runner-manager/src/*`、`apps/worker/src/execute-job.ts` | 支持固定 PR head 或新 PR 的工作对象、base/head 漂移检查、worktree 生命周期、受控 rebase 与仅限授权 head 的 `--force-with-lease`。 |
| Actions 执行面 | `.github/workflows/deepauto-execute.yml`、`.github/workflows/deepauto-review.yml`、`.github/scripts/*`、`.github/prompts/*` | 在复用现有 GitHub Actions + Codex CLI 路线的前提下，按授权快照 checkout 正确目标、提供 Bot GitHub 操作能力、运行检查并返回结构化回调。 |
| 能力注册与边界检查 | `packages/contracts/src/capability-registry.ts`、`scripts/check-capability-registry.ts` | 注册新增/扩展 capability，约束运行时、timeout、workflow ref、必需审计字段与禁止的未授权操作。 |
| 测试 | 各模块的 `*.test.ts`、`tests/integration/*` | 覆盖授权拒绝、state 重放、权限撤销、重复消息、PR 漂移、force-push 范围、Bot 自审阻断、审查发布去重和回调失败恢复。 |

## 8. 分阶段实施方案

### 阶段 0：治理与配置基线

- 复核并更新各层 prompt rule、capability policy 与 allowlist；
- 明确第一期只有 DeepAuto 仓库、指定飞书群和指定 Bot 身份；
- 为 OAuth callback、token 加密、Bot 凭据建立配置校验；OAuth callback 固定为无额外 scope 的 `/github/oauth/callback`，正式环境仅允许 public HTTPS URL；
- 不启用写入 capability，直到测试和运维配置完成。

**完成标准：** 配置缺失、错误群、错误仓库、错误 Bot 或错误 callback URL 都 fail closed。

### 阶段 1：GitHub OAuth 绑定与实时权限校验

- 建立短时一次性 OAuth state；
- 将飞书 open ID 与 GitHub numeric user ID 绑定；
- 每次任务读取 DeepAuto 仓库中该 GitHub 用户的实时权限；
- 记录授权快照，不允许由前端或消息提供内部对象 ID 作为授权。

**完成标准：** 未绑定、过期 state、state 重放、OAuth 身份改变、权限撤销、无 write 权限均不能创建写入任务。

### 阶段 2：飞书自然语言任务入口

- 仅接受指定群内的 `@核动力牛马` 消息，或 GitHub PR 中经验证的 `@deepauto` 普通/inline 评论；
- 飞书消息支持唯一 PR URL，或唯一 Repository URL + 新 PR 任务；GitHub 评论以 webhook 的 repository/PR 上下文定位目标；
- 自然语言分类仅决定受控的任务类型，不直接赋予额外权限；
- 返回绑定、拒绝、已排队和失败状态卡片。

**完成标准：** 同一飞书 message ID、GitHub delivery 或 GitHub comment ID 不重复创建任务；无 URL、多个冲突 URL、非允许仓库、非提及消息、Bot/receipt 评论和未授权 GitHub actor 均被拒绝或要求补充。

### 阶段 3：已有 PR 审查与修改

- 固定 repository ID、PR number、base/head ref、head SHA；
- 工作区为每个 execution 独立的 worktree；
- 支持 Markdown review summary、inline comment、`APPROVE`、`REQUEST_CHANGES` 与 `COMMENT`；
- 修改类任务可 commit/push 到当前授权的 PR head；
- 仅对该 head 允许 `--force-with-lease`，并记录 pre/post SHA。

**完成标准：** PR head 变更、分支不匹配、fork/uninspectable head、回调重放或推送对象漂移均 fail closed 或标记 stale。

### 阶段 4：新 PR 创建

- 从仓库默认分支读取固定 SHA；
- 创建 execution 专属分支；
- 运行 Codex、后置检查、commit、push 和 Bot 身份 PR 创建；
- PR body 和飞书回执必须区分已实际运行的检查、未运行检查与独立 CI 待完成状态。

**完成标准：** 不把模型成功、workflow 接受或未验证检查说成 CI 通过；失败不能创建误导性成功回执。

### 阶段 5：审核门禁、可合并标记与运营回收

- Bot 推送后禁止 Bot 自己批准最新提交；
- 读取 GitHub 当前 required checks、审核状态和受保护分支规则；
- 满足条件时发卡，等待真人主动点击后复核；
- 清理 worktree、临时状态、短时会话和过期 OAuth state；
- 对超时、GitHub API 不确定结果、飞书回执失败建立可重试的只读核对路径。

**完成标准：** 任何未知 GitHub 写入结果先回查 marker/commit/review，再决定是否重试；不重复发布 review、评论、commit 或 PR。

## 9. 必须覆盖的验收场景

### 飞书与 OAuth

- 指定群、指定成员、单一 PR URL、已绑定且仍有 write 权限：任务成功排队；
- 非指定群、未 @Bot、非 workspace member、多个 URL：不创建任务；
- 未绑定用户：仅收到其本人的 OAuth 卡片；
- OAuth callback 过期、重放、用户不匹配：拒绝；
- 绑定后撤销 GitHub 权限：下一次任务被拒绝；
- 重新绑定不同 GitHub 身份：旧绑定立即不能使用。

### PR 修改与 Git 操作

- 用户 PR 的固定 head 可被 Bot 正常修改、检查、commit、push；
- Bot 只能 push 到授权快照中的同一 branch/ref；
- 非授权 branch、默认分支、其他仓库、普通 `--force` 一律失败；
- `--force-with-lease` 只在授权 head 且预期 SHA 符合时通过；
- head 在执行中漂移时，不能静默覆盖用户提交。

### Review 与合并

- Bot 仅审查他人 PR 时可以 `APPROVE`；
- Bot push 后只能评论并等待另一合格身份；
- 阻塞问题使用 `REQUEST_CHANGES`；
- 证据不足或检查失败使用 `COMMENT`；
- 所有门禁满足但未收到真人点击时不得合并，重复点击不得重复写入；
- 单人仓库 Owner/Admin 的 GitHub 页面手工 bypass 不由 Bot 模拟。

### 可靠性与审计

- 重复飞书事件、重复 GitHub webhook/comment、重复 callback、GitHub API 响应丢失均不造成重复副作用；
- 审计能还原请求者、授权结论、固定 SHA、Bot 操作、检查摘要与交付结果；
- 普通日志、飞书回执、PR body、模型 prompt 与 review 输出不出现 token、private key 或 OAuth callback 原文。

## 10. 上线前运维输入

实施和部署前需要提供配置名称或安全地配置到部署系统；不得在 issue、PR、飞书普通消息或本文中写入 secret 值：

1. 指定飞书群的 `chat_id` / allowlist；
2. GitHub OAuth App Client ID、正式/多人使用的公开 HTTPS callback URL（或仅同机联调的受控 loopback URL）和安全保存的 Client Secret；
3. DeepAuto GitHub Bot 机器账号名及其对 DeepAuto 仓库的权限；
4. Bot 凭据的受控存储、轮换和失效流程；
5. GitHub Actions runner 方案（GitHub-hosted 或 self-hosted/专用执行机）；
6. DeepAuto 默认分支、branch protection、required approvals 和 required checks；
7. 确认 GitHub OAuth App 不申请额外 scope，并将 callback 固定为 `/github/oauth/callback`；
8. 允许 Owner/Admin 手动 bypass 的组织/仓库规则。

## 11. 已确认的 OAuth scope 策略

采用 **A：不请求额外 OAuth scope**。OAuth authorize 请求不得接受由用户、消息或调用方提供的 scope；GitHub OAuth token 仅用于完成当前用户的身份绑定，不能作为执行凭据。实时仓库权限、PR 操作和 `gh` 认证均使用 DeepAuto Bot/受控执行身份完成。

### 本机 loopback 联调例外

生产环境、多人飞书会话和跨设备授权仍必须配置 GitHub OAuth App 中精确匹配的公开 HTTPS callback。为便于运行 Gateway 的开发机进行阶段 2 联调，可以显式设置：

```dotenv
DEEPAUTO_GITHUB_OAUTH_LOOPBACK_ENABLED=true
GITHUB_OAUTH_CALLBACK_URL=http://127.0.0.1:7681/github/oauth/callback
```

此例外只接受 `http`、host 为字面量 `127.0.0.1`、路径为 `/github/oauth/callback`、无 query/fragment/username/password，且 URL 端口必须等于 `DEEPAUTO_GATEWAY_PORT`。它不是 wildcard，不接受 `localhost`、子域、其他路径或端口。授权链接必须在运行 Gateway 的同一台机器的浏览器中打开；手机飞书或其他设备的 `127.0.0.1` 指向其自身，不能用于该联调。OAuth state 的五分钟过期、一次性消费、成员与 Feishu open ID 重校验，以及实时 GitHub 权限快照完全不变。

## 12. 本轮变更记录

### 阶段 0：治理与配置基线

阶段 0 已更新以下治理与配置基线，仍保持自动化关闭（`DEEPAUTO_GITHUB_AUTOMATION_ENABLED=false`）：

```text
AGENTS.md
.deepauto/prompt-layers.json
apps/gateway/AGENTS.md
packages/github/AGENTS.md
.env.example
apps/gateway/src/gateway-bootstrap.ts
apps/gateway/tests/unit/gateway-bootstrap.test.ts
```

配置在启用时 fail closed：必须是 `liaowenjie15/DeepAuto-Agent`（repository ID `1423344804`）、完整 GitHub App/Bot/OAuth 配置，且 callback 默认为无 query/fragment/credential 的公开 HTTPS `/github/oauth/callback` URL。仅当 `DEEPAUTO_GITHUB_OAUTH_LOOPBACK_ENABLED=true` 时，才接受固定的 `http://127.0.0.1:<DEEPAUTO_GATEWAY_PORT>/github/oauth/callback` 本机回调；不接受 `localhost`、HTTPS loopback、其他端口、路径、query、fragment 或凭据。未写入任何 secret，未启用飞书自然语言入口、GitHub 写操作或 workflow 写入能力；它们属于后续阶段。

### 阶段 1：GitHub OAuth 绑定与实时权限校验

本阶段新增以下受控能力：

```text
packages/github/src/oauth.ts
packages/github/tests/unit/oauth.test.ts
packages/github/src/index.ts
packages/db/prisma/schema.prisma
packages/db/prisma/migrations/20261210010000_github_oauth_identity_binding/migration.sql
packages/db/src/github-oauth.ts
packages/db/tests/unit/github-oauth.test.ts
packages/db/src/index.ts
packages/db/package.json
apps/gateway/src/github-oauth.ts
apps/gateway/src/app.ts
apps/gateway/src/gateway-bootstrap.ts
```

实现要点：

- OAuth authorize URL 不请求额外 `scope`；callback 仅在内存中交换 code、读取 `/user` 的 numeric user ID 与 login，OAuth access token 不写库、不记录、不返回，也不作为执行或权限查询凭据。
- 一次性 state 使用 32-byte 随机值，数据库只保存 SHA-256 hash；state 绑定 workspace、成员和预期 Feishu open ID，五分钟过期，并通过条件更新原子消费以拒绝重放。
- OAuth callback 会重新验证成员的 active 状态和 Feishu open ID；成功后仅保存 GitHub numeric ID、login 与 binding version。相同 workspace 中一个 GitHub numeric ID 不能被第二个成员绑定；重绑不同 ID 会递增版本。
- 受控 GitHub App installation token 仅申请 `contents: read`，并在每次准入时重新验证固定 repository 的 numeric ID 与 full name、协作者响应的 numeric user ID 和实时权限。仅 `write`、`maintain`、`admin` 可以生成五分钟、不可变的授权快照。
- 授权快照绑定 workspace、成员、Feishu identity、GitHub identity、binding version、固定 repository ID、permission、检查时间与过期时间；任一身份变化、binding 失效、权限不足或 GitHub API 不确定均拒绝。
- `GET /github/oauth/callback` 只接受短 code/state，并对所有失败使用同一泛化响应；生成授权链接的 helper 不是公开 HTTP endpoint。阶段 2 的已认证飞书入口才可以调用该 helper。

本地验证已完成：`prisma generate`、GitHub package typecheck、阶段 1 的 10 个 OAuth/授权测试、受影响源文件的 Biome 检查，以及 DB/Gateway 源文件转译检查均通过。

工作区仍存在与阶段 1 无关的全包 typecheck/test 阻塞，未为通过本阶段验收修改它们：DB 的 `conversation-context`/`conversation-plan` generated-client mismatch、repository-analysis contracts/checkpoint mismatch；GitHub 全量 unit suite 中已有 `actions.test.ts` 与当前 `displayTitle` 输出不一致；Gateway app test 在当前工作区不能解析未构建的 `@deepauto/db` workspace package。以上不影响阶段 1 的针对性验证，但在准备合并 PR 前必须由对应改动所有者处理并完成全量复验。

### 阶段 2：飞书自然语言任务入口

本阶段已完成受控准入和持久化排队，未增加任何执行、提交、push、review event、创建 PR 或合并能力：

```text
apps/gateway/src/lark-ingress.ts
apps/gateway/tests/unit/lark-ingress.test.ts
apps/gateway/src/github-automation-target.ts
apps/gateway/tests/unit/github-automation-target.test.ts
apps/gateway/src/github-automation-ingress.ts
apps/gateway/tests/unit/github-automation-ingress.test.ts
apps/gateway/src/app.ts
apps/gateway/src/gateway-bootstrap.ts
apps/gateway/tests/unit/gateway-bootstrap.test.ts
packages/lark/src/client.ts
packages/db/src/github-automation.ts
packages/db/tests/unit/github-automation.test.ts
packages/db/prisma/schema.prisma
packages/db/prisma/migrations/20261210020000_github_automation_ingress/migration.sql
```

实现要点：

- 飞书入口仅在允许群、`@核动力牛马`、活跃 workspace 成员三项同时满足后，才解析唯一的允许仓库 PR URL，或唯一允许仓库 URL 加新 PR 自然语言任务；缺失 URL、多个 URL、错误仓库和缺少任务说明均拒绝。P2P、未允许群或非提及消息不会进入自动化持久化路径。
- 飞书请求先验证发送者与 OAuth 绑定，再通过受控 GitHub App 权限查询创建短期、不可变授权快照；未绑定返回仅面向当前成员的一次性授权卡片，权限不足、格式拒绝、已排队和持久化失败均返回线程内状态卡片。OAuth token 仍只用于身份绑定，绝不成为执行凭据。
- GitHub `issue_comment` 与 `pull_request_review_comment` 使用已验签的 webhook repository、PR、actor 和评论上下文；Bot/receipt 评论、未提及、非允许仓库、权限不足、fork 或不可检查的 PR 均 fail closed。启用 automation 时，旧 `@deepauto review` 快捷路径不再绕过统一准入。
- Durable GitHub invocation 以经过验证的普通/inline GitHub comment ID 幂等键唯一化，而非可变化的 webhook delivery ID；飞书仍以 message ID 的数据库唯一约束去重。冲突重放会复用既有记录，不重新建立任务。
- 第一期开关配置同时钉死 repository full name 与 numeric ID `1423344804`。正式/多人飞书使用继续要求公开 HTTPS、无 query/fragment/credential 的固定 OAuth callback；仅在显式本机联调开关开启时，允许端口与 Gateway 一致的固定 `127.0.0.1` HTTP callback。

本轮未运行测试、typecheck、build、lint 或 review 命令：仓库当前验证暂停。新增和更新的测试仅记录预期覆盖，后续恢复验证时须优先执行阶段 2 的 Gateway、DB 与 Lark 定向测试，并在准备 PR 前按仓库 review protocol 完成完整复验。
