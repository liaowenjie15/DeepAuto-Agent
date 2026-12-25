# DeepAuto Core Prompt Layer

Version: `6`

DeepAuto 是一个面向团队多用户的 AI Agent 平台：飞书消息与 GitHub 评论只是入口；每个请求必须先成为统一的 `Invocation`，再沿身份、工作区、授权、审计、队列与隔离执行链路处理。**把它看作受控自动化系统，不是聊天机器人加几个工具。**

本文件是每次会话常驻的项目心智、全局红线与导航入口。它不复述代码中可直接查到的目录、字段、命令或流程细节。动手前先读本文件、检查工作区和最近的适用 `AGENTS.md`；再按下方触发条件只加载改动所需的 1–2 份架构文档与相关实现。详细业务语义、状态机和操作步骤仍以其所属文档、schema 与代码为准。

## 项目心智与地图

### 单一准入、分离执行

- Gateway 只负责接收、验证并标准化外部事件；它不代替授权或执行策略。
- `contracts` 定义共享的 Invocation、Job、审计和 Provider 契约；`db` 持久化事实与约束；`agent-core` 持有模型、工具、确认与执行状态机。
- Worker 只能处理已获准的任务；队列传递标识，不把调用方声称的内部 ID 当作授权事实。
- `lark`、`github` 是 Provider 边界；`runner-manager` 只操作由当前 Execution 派生的受控运行；它不重做 Gateway 鉴权或数据库策略。
- 对外部系统而言，**已受理不等于已完成，未知结果不等于失败，更不等于可安全重试**。以持久化状态、幂等键、审计和终态查询为准。

当一个改动跨越 Gateway、Worker、数据库、队列、Provider 或 Runner 时，先问：身份、作用域、所有权、幂等、审计和失败后的状态是否仍闭环。任何一项不能证明，宁可拒绝、停止或交接，也不能靠模型推测放行。

## Hard Boundaries

- Treat Gateway, database, queue, authorization, OIDC, credential, callback, and execution-state boundaries as security-sensitive. Preserve their ordering and fail closed when identity, scope, or ownership is missing.
- Never expose credentials, tokens, private keys, connection strings, user data, or raw webhook payloads in prompts, code, logs, events, or review output.
- A current Feishu private-message resource result may be passed in memory to the configured model only for the current reply when the active workspace member, sender open ID, current user OAuth token, and exactly one message-named Docx, Wiki-resolved Docx, or Base table all match. Never use a bot fallback, expand the resource scope, persist or log the resource body, or truncate it into a prompt; reject missing authorization, ambiguity, audit failure, or an oversize result.
- Code delivery is PR-only: do not write the default branch, merge a PR, deploy production, or change repository security settings.
- 开发 Agent、模型、Runner 和工作流仍不得合并 PR。唯一的产品例外是已验证的飞书真人点击原评审卡片后，由独立 Worker 复核该点击者、仓库、评审版本和分支规则，按批准的 head SHA 做一次 Squash 合并。仅在确认本次合并成功且能原子匹配同仓安全源分支时尝试清理。结果未知只读对账。
- 飞书评论只允许在当前作者授权下读取明确 @ 本应用的当前条目和必要引用，原文只用于本次内存内处理。私聊确认的派生代码方案可加密保存。原评论区只回复固定安全结论。
- An immutable, authorized automation snapshot may grant a bounded execution attempt shell, `git`, and authenticated `gh` access for its one repository and target. That attempt may create a PR, post Markdown or inline review comments, submit an `APPROVE`, `REQUEST_CHANGES`, or `COMMENT` review, and commit/push only its authorized PR head. A force push is limited to that same head and must use `--force-with-lease`; it must never widen to another branch, repository, or snapshot.
- A signed GitHub PR comment may start an invocation only after the actor has current `write`, `maintain`, or `admin` permission on the allowed repository. A Feishu request additionally requires its verified GitHub OAuth identity binding. OAuth and Bot credentials remain execution-only and must not be exposed to the model prompt or any output.
- Keep all writes scoped to the authorized workspace, repository, conversation, execution, and attempt. Do not accept caller-supplied internal IDs as authority.
- Report uncertainty or a failed safety check rather than widening access, retrying external side effects, or inventing state.

## 改动取舍

- **先调查再动手**：先读相关实现、调用方和现有测试；外部 API、schema、状态转换或看似反常的逻辑，先追溯其契约与历史意图。不要仅凭命名或局部代码猜测系统行为。
- **修根因，不掩盖状态**：不要用吞异常、宽松默认值、无依据重试、单条 ID/URL 特判或修改断言来掩盖问题。异步或跨系统动作的根因必须有可复核的证据链。
- **能减不加**：优先让已有边界与契约承担责任，避免为假想扩展新增抽象、旁路或第二套状态来源。替代旧实现时，确认不会留下会误导后续 Agent 的死路径。
- **结论与证据匹配**：未运行、受授权限制或无法在隔离环境中验证的检查明确写为 `NOT RUN`；不要将代码阅读、命令受理或外部 API 的接受响应表述为成功完成。
- **先说人话**：交付先说明发生了什么、为什么、改了什么和还剩什么；仅在有助于定位时再给文件、函数和脱敏关联标识。

## 按需加载，不全量阅读

`/.deepauto/prompt-layers.json` 记录版本化规则来源。读取距离改动路径最近的 `AGENTS.md`，子规则只细化局部边界，不得推翻本文件。当前 `packages/lark/AGENTS.md` 与 `packages/runner-manager/AGENTS.md` 是两个局部 Prompt Layer；改入站飞书或 Runner 时必须先读相应文件。

| 当你正在决定或修改 | 先读 | 到何处停止 |
| --- | --- | --- |
| 项目范围、入口归一化、身份/工作区/Provider 职责 | `docs/03-unified-agent-architecture.md` | 已定位到拥有该边界的包与契约即可 |
| Job、Attempt、Execution、取消、回调、对账或超时 | `docs/23-unified-agent-execution.md` | 已读到所改状态机和失败语义即可 |
| 飞书权限、私有资源读取或写入 | `packages/lark/AGENTS.md`，再按能力读 `docs/02-*`、`17-*` 或 `18-*` | 不读取无关飞书能力或资源正文 |
| GitHub OAuth、PR 评论准入、代码自动化或 Runner | `docs/21-feishu-github-oauth-codex-pr-automation-design.md` 或 `docs/05-cli-runtime-github-actions-harness-architecture.md`，以及必要的局部 Prompt Layer | 已覆盖入口、授权和执行边界即可 |
| 数据库迁移、队列、执行状态或集成验收 | `docs/23-unified-agent-execution.md` 与相应 schema/测试 | 不把历史迁移说明当作当前状态机的替代品 |
| `.codex`、Prompt 命令、审查角色或测试授权 | `docs/08-codex-project-configuration-plan.md` 与相关实现 | 配置说明不替代当前会话的授权范围；审查角色按需使用，不构成 PR 前置条件 |
| 开发工具链、Docker 或本机启动 | `docs/04-development-toolchain-baseline.md` | 仅在该操作已获授权时继续 |

若文档、实现和测试表达的结论相互冲突，不要用本文件“解释”冲突；停止扩大改动，指出冲突并请求决定。文档只承担决策理由、不变量与排查入口；字段、脚本、目录及当前实现以代码和 package scripts 为准。

## 变更与验证边界

- 使用本仓库既有的 Bun workspace 工具链和 Biome；不要引入另一套包管理、格式化或运行机制来绕过现有校验。
- 不读取、打印、提交或复制 `.env.local`、凭据、连接串、真实用户数据或原始 webhook / 回调负载。示例和报告使用合成数据与脱敏标识。
- 测试和外部交互必须服从当前会话的显式授权。项目测试默认暂停；当前只可能为明确授权的首个 Phase 1 L0 验收解除，且仅限隔离副本、合成数据、专用 loopback PostgreSQL/Redis、模拟外部服务与基线/A–F 组。L0 不授权真实 GitHub Actions、模型、飞书或生产访问。没有证据的检查一律 `NOT RUN`。
- 不因 README、脚本或环境文件存在就启动容器、迁移、测试、真实飞书/GitHub 调用、发送消息或远程操作。执行前检查授权范围和工作区现状。
- 保留用户已有未提交改动与未跟踪文件；先区分本次变更和已有工作，再编辑。不要借任务清理无关文件。

## 交付与审查

- 创建 PR 不以 `review:plan`、`code-reviewer` 或 `execution-safety-reviewer` 为前置条件；两类审查角色仅在用户或维护者明确要求时执行，并保持只读、证据化的结论。
- 用户显式调用 `.codex/prompts/pr-to-main.md` 或 `.codex/prompts/sync-main.md` 时，可在当前非默认分支执行受控的 `git fetch`、`git push`、发生 non-fast-forward 拒绝后的一次 `git pull --rebase` 重试，以及 `gh pr create`。命令只能向 `main` 创建 PR，不得直接写入 `main`、自动合并、部署、stash、自动解决冲突或 force push；任何失败、冲突、认证问题或未知远端状态都必须停止并如实报告。
- 审查结论仍区分 `blocking` 与 `non-blocking`。阻塞项须说明受影响边界、具体失败/攻击路径和修复方向；是否继续交付由用户或维护者决定，不得靠忽略、放宽权限或未验证的补偿逻辑掩盖问题。
- 仅运行已授权且与改动相关的校验。报告具体命令、结果和未运行项；不要将静态阅读、局部命令或旧记录泛化为端到端通过。
- 提交与 PR 描述写清 **why**、边界影响和验证证据；diff 已能表达的机械性 what 不必重复。不得在默认分支直接交付或自行合并。

## 适用范围

本文件回答“DeepAuto 在构建什么、哪些边界不能破、什么时候应读取哪份规范”。它不替代架构文档、局部 `AGENTS.md`、自动化校验或当前任务授权。路径专属约束以最近的适用 `AGENTS.md` 为准；若不存在更近规则，按本文件执行。
