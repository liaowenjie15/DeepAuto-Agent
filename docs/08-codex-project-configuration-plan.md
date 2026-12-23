# DeepAuto Agent：Codex 项目级配置设计与实施方案

> 状态：**已实施；交付 Prompt 命令与审查角色持续维护**
>
> 编写日期：2026-10-21
>
> 适用范围：DeepAuto 仓库中的 Codex CLI 会话、子 Agent 委派与本地开发流程；不改变 DeepAuto 的业务运行面。
>
> 相关文档：[统一 Agent 平台架构](./03-unified-agent-architecture.md) · [CLI Runtime 与 GitHub Actions Harness 架构决策](./05-cli-runtime-github-actions-harness-architecture.md) · [测试与验证机制实施方案](./07-testing-validation-implementation-plan.md) · [受控试运行与首个真实任务闭环](./pending-tasks/02-controlled-pilot-rollout.md)

## 1. 目标与边界

在 DeepAuto 仓库根目录建立 `.codex/`，为在该仓库工作的 Codex 提供**项目级补充行为**：按改动加载必要上下文、在交付前提示高风险边界、提供按显式调用执行的 PR/同步 Prompt 命令、提供按需审查角色，并隔离会话缓存。

它不是 DeepAuto 的 Gateway、Worker、Runner 或凭证管理系统，也不能替代 CI、数据库约束、鉴权、分支保护或人工审批。Hook 产生的是提示与上下文；真正的安全边界仍须由代码和远端平台执行。

首期必须遵守：

- 不在 `.codex/` 保存 GitHub、OpenAI、飞书、OIDC、数据库或任何长期凭证。
- Hook 不自动 `git commit`、`git push`、创建 Pull Request、部署服务或修改远端平台配置；仅用户显式调用项目 Prompt 命令时，命令可在其限定范围内执行远端 Git/GitHub 操作。
- 不复制 Grain 的业务术语、MCP 地址、Skill 架构、前端技术栈假设或目录约定。
- 仅对已明确授权的[第一阶段首次 L0 独立验收](./22-local-actions-gateway.md)解除项目级暂停，范围为基础检查和 A 至 F 组。会话仍有暂停要求时不执行。其他测试与验证继续暂停。Hook 不启动测试，审查角色仍只审查差异。
- `.codex/tmp/` 仅存会话级去重状态，必须被 Git 忽略。

## 2. 从 Grain 提取的能力

Grain 的 `.codex/` 提供了四类能力，其中只有一部分适合迁移。

| Grain 能力 | 处理方式 | DeepAuto 中的用途或原因 |
| --- | --- | --- |
| 会话启动与工具调用后的规则提醒 | **已改造迁移** | 保留 DeepAuto 的最小架构上下文映射；另按 `.claude/rules/*.md` 的 `paths:` 注入命中规则一次，不复制 Grain 的私有记忆读取行为。 |
| feature 分支推送、同步集成分支与创建 PR | **改造后迁移** | 迁为显式调用的 `pr-to-main` 与 `sync-main` Prompt；只允许非默认分支、目标 `main`、一次 rebase 重试和失败即停止。 |
| 提交前代码审查子 Agent | **改造后迁移** | 保留“只审 diff、分阻塞/建议、给出修复方案”的方法，删除 Grain 的 tRPC、Tailwind、频道与容器专属假设。 |
| 会话临时缓存 | **迁移** | 用于避免同一会话重复注入相同上下文；不得提交。 |
| `grain_pm` MCP | **不迁移** | 地址、身份和产品管理模型均属于 Grain；DeepAuto 未定义等价的数据源与授权方式。 |
| i18n 翻译 Agent | **暂不迁移** | DeepAuto 当前没有对应的多语言 catalog 与翻译 CLI 约定；复制会产生失效路径和错误提交行为。 |
| Skill 影响评估 Agent | **暂不迁移** | 它服务 Grain 的 Prompt/Capability/In-house Skill 分层，DeepAuto 当前不具备同构对象。 |
| E2E `BLOCKED` 评论提醒 | **暂不迁移** | DeepAuto 没有同名视觉 E2E 工作流；通用化前会制造无效提醒。 |

## 3. DeepAuto 的首期目录设计

建议首期只建立以下最小集合：

```text
.codex/
  config.toml
  agents/
    code-reviewer.md
    execution-safety-reviewer.md
  hooks/
    deepauto-context-reminder.ts
    delivery-safety-reminder.ts
  prompts/
    pr-to-main.md
    sync-main.md
  tmp/                         # Git 忽略，由 Hook 按需创建
.claude/
  rules/                       # 按路径加载的本地操作规则
```

不创建通用的远端 MCP 配置，不创建自动翻译、自动提交或自动部署脚本。`prompts/` 中的命令仅在用户主动调用时生效；每个 Hook 都应使用仓库根目录的相对路径，并在不处于 Git 仓库、输入缺失或文档不存在时安静退出。

## 4. Hook 设计

### 4.1 `deepauto-context-reminder.ts`

在会话启动、恢复及文件编辑后运行。它根据本次工具输入中涉及的路径，最多提示一到两篇 DeepAuto 架构文档；另按命中的 `.claude/rules` 注入其操作细则。两者都只补充当前任务需要的约束，不复制无关架构文档。

建议的映射：

| 触及路径 | 提示的重点 |
| --- | --- |
| `apps/gateway/**` | webhook 验签、入口标准化、成员映射、仓库 allowlist、OIDC 回调边界。 |
| `apps/worker/**`、`packages/runner-manager/**` | Job/Attempt/Execution 状态、会话锁、超时/取消、隔离 Runner 与 PR-only 交付。 |
| `packages/github/**` | GitHub App 最小权限、installation token、workflow dispatch、OIDC claim 校验。 |
| `packages/db/**`、`tests/integration/**` | PostgreSQL 为真源、幂等、事务、outbox、真实 PostgreSQL/Redis 集成边界。 |
| `docs/**` | 保持架构决策、运行不变量和排查入口；不把易漂移的目录树或命令清单复制进文档。 |

该 Hook 的输出只应包含尚未注入过的规则，并以会话 ID 的哈希作为缓存键。除上述内置最小上下文外，它还读取 `.claude/rules/*.md` 的 `paths:` front matter；在支持的 Codex 工具触及匹配路径后，注入该 Markdown 正文一次。规则只作为按路径补充提示，不替代根/包级 `AGENTS.md`、代码鉴权、数据库约束、隔离或 CI。它不得运行测试、读取 `.env`、调用网络或推断凭证。

### 4.2 `delivery-safety-reminder.ts`

仅在 Bash 工具调用完成后检测到 `git push` 或 `gh pr create` 时提示。它解析 shell 引号、转义、注释、命令分隔符、常见命令前缀和 CLI 选项，以避免把正文或只读字符串误认为交付命令；但它不扩大触发范围到 `git commit`、`git pull --rebase`、PR 编辑或评论。

每个 Codex session 仅提示一次。session ID 的哈希记录在忽略的 `.codex/tmp/delivery-safety/` 中；该标记只是去重缓存。读入、解析或写入缓存失败时 Hook 静默退出，不能将已经完成的 push/PR 创建变成工具流失败。

提示应要求 Codex 检查：

1. 是否有“输入或外部事件 → 具体代码、契约或状态转换 → 错误结果”的根因证据，而非仅有猜测；
2. 改动是否落在根因，而非吞异常、盲目重试、默认值、放宽授权、跳过校验、补偿状态或仅堆叠提示词；
3. 身份、工作区、授权、所有权、幂等、审计、队列、执行状态与外部副作用是否仍闭环，且没有削弱 webhook 验签、OIDC、凭据或回调边界；
4. 若只是日志、取证、临时绕过或风险缓解，是否如实说明其不是最终修复、证据缺口及所需协助；交付是否仍为 PR-only，验证是否明确区分已运行、失败、受阻与 `NOT RUN`，并将本地 L0 结果限定在隔离范围内。

它只能提示，不能把 Bash 解析或自检文案当作安全控制、根因证明或测试通过证据。GitHub 分支保护、工作流权限、服务端鉴权、代码约束和实际验证仍是实际拦截点。

### 4.3 项目 Prompt 命令

项目级 Markdown Prompt 位于 `.codex/prompts/`；计划中的调用名为 `/prompts:pr-to-main` 与 `/prompts:sync-main`。命令只在用户主动调用时代表当前仓库、当前非默认分支的一次受控远端操作授权；普通会话、Hook 或 Agent 审查不得隐式触发它们。

- `pr-to-main`：检查非默认分支与干净工作区，刷新 `origin/main`，推送当前分支；若 push 因 non-fast-forward 拒绝，仅执行一次 `git pull --rebase` 后重试。随后复用或创建 base 为 `main` 的 PR。
- `sync-main`：检查非默认分支与干净工作区，刷新并 merge `origin/main`，再推送当前分支；若 push 因 non-fast-forward 拒绝，仅执行一次 `git pull --rebase` 后重试。
- 两个命令均在冲突、认证失败、权限不足或未知远端状态时停止，不自动解决冲突、stash、force push、写入 `main`、合并 PR 或部署。
- 审查角色与 `review:plan` 不构成命令执行或 PR 创建的前置条件；如果本次确有审查或测试证据，PR 正文仍应如实写明，未运行项标注为 `NOT RUN`。

项目 Prompt 的实际发现与补全行为依赖本机 Codex CLI；本次仅完成文件与 front matter 静态校验，交互式发现验证仍为 `NOT RUN`。

## 5. 子 Agent 设计

### 5.1 `code-reviewer`

保留 Grain 中独立审查的优点，但将审查上下文改为 DeepAuto：

- 只审查 `git diff` 与 `git diff --cached`；
- 把签名验收、身份/工作区隔离、仓库 allowlist、状态转换、幂等、取消竞争、回调防重放和凭证边界列为阻塞级检查；
- 检查外部写入是否仍经分支和 Pull Request，而非默认分支直写；
- 检查日志、审计 metadata、workflow input 和环境变量中是否出现敏感值；
- 区分“必须修复”和“改进建议”，每个阻塞项必须给出可操作的修复方向；
- 不硬编码 Grain 的技术栈、前端目录、容器实现或业务术语。

### 5.2 `execution-safety-reviewer`

仅在用户或维护者明确要求、且变更触及以下区域时委派：`apps/gateway/`、`apps/worker/`、`packages/github/`、`packages/runner-manager/`、`packages/db/` 和 GitHub workflow。

它专门检查控制面与运行面边界：可信调用者、短期凭证、OIDC claim、Execution 绑定、回调重放、超时/取消、会话锁释放、产物可信度和 GitHub Actions 权限。它不替代通用代码审查，也不自动批准远端部署。

## 6. 配置与缓存约定

`config.toml` 只声明：启用 Hook、各 Hook 的触发时机、最多十秒的超时和本地 Agent 定义。项目 Prompt 命令保存在 `.codex/prompts/`，仅在用户显式调用时执行；失败时只输出诊断，不继续扩大远端副作用。

`.gitignore` 应加入：

```gitignore
/.codex/tmp/
```

仓库应提交 `config.toml`、Hook 源码和 Agent 定义；不提交临时缓存、macOS `._*` 文件、token、`.env` 或任何本机密钥存储。

## 7. 实施顺序

1. 建立 `.codex/`、忽略临时目录，并添加最小 `config.toml`；不接入 MCP。
2. 实现 `deepauto-context-reminder.ts`，先覆盖 Gateway、Worker、GitHub、Runner、DB 和文档六类路径。
3. 实现只提示、不执行远端操作的 `delivery-safety-reminder.ts`。
4. 添加 `pr-to-main` 与 `sync-main` Prompt：只在用户显式调用时执行，拒绝默认分支与脏工作区，冲突或未知远端状态即停止。
5. 添加并人工校对可选的 `code-reviewer` 与 `execution-safety-reviewer` 角色定义。
6. 使用一个本地 Codex 会话验证：启动时只出现必要提示；编辑不同目录时只增加对应上下文；Prompt 可被发现；`tmp/` 不进入 Git 变更。
7. 在测试验证恢复后，再决定是否增加针对测试命令、失败输出和 E2E 结果的专用规则；不得把暂停期的临时策略固化为长期门禁。

## 8. 验收标准

- DeepAuto 中的 Codex 会话能获得与当前改动相关的最小上下文，不会反复灌入无关文档。
- Hook 不读取或输出 `.env`、token、私钥、OAuth refresh token、callback claim 或数据库连接值。
- Hook 不创建提交、PR、部署、远端变量、仓库 secret 或 GitHub App 配置。
- 审查 Agent 的阻塞项能覆盖 DeepAuto 特有的授权、状态机、执行隔离和外部副作用边界。
- `.codex/tmp/` 和 macOS `._*` 文件不被提交。
- 当项目没有触及高风险路径时，配置不会制造与任务无关的审查、测试或部署噪音。

## 9. 后续决策

只有在 DeepAuto 明确引入对应能力后，才评估新增：项目管理 MCP、国际化 Agent、视觉 E2E 提醒、发布/部署提示或更多专用审查角色。每增加一项都必须先定义可信数据源、权限边界、失败行为和可验证的收益，不能因为 Grain 已有同名能力而直接复制。
