# PR AI 审查与测试生成能力迁移方案及验收记录

> 日期：2026-12-07
> 最近更新：2026-12-08
> 状态：第 1 至第 6 步已写入代码；本地单测、集成测试、类型检查和构建通过；实际 GitHub PR 与远端 CI 待验收
> 参考仓库：`/Users/liaowenjie/Desktop/chatgpt-create-unit-tests`，当前克隆提交 `4559308`
> 目标仓库：DeepAuto Agent

## 1. 目标与已确认的产品决定

把参考仓库的“分析 PR 改动并给出测试、代码、安全和扩展性建议”迁移到 DeepAuto，同时实现参考仓库没有完成的能力：让代码任务在自己的分支中实际补充测试，并用项目检查和 PR CI 验证结果。

**AI 应读取获授权 PR 的完整文本 diff。** 不设置参考仓库的 10,000 字节整包拒绝阈值，也不因 diff 较大就只看部分文件。单次模型上下文装不下时，执行器分段提供完整 diff，并允许 Agent 继续读取改动文件、调用方及现有测试。必须记录每个文件的读取状态；仍有遗漏时明确返回“审查未完成”，不能生成覆盖全部改动的结论。二进制文件、子模块及 Git 无法展示的内容单独标识，不把“已取得文件变化元数据”写成“已审查内容”。

DeepAuto 的既有边界仍适用：仓库和 PR 必须属于已授权 Workspace；凭据、令牌、私钥、连接串、真实用户数据和原始 webhook 载荷不得进入模型提示、日志或 Review 正文。若实际 diff 含这些内容，应报告该文件无法送审并将本次审查标为未完成，而不是静默裁掉一段后宣称已读完。普通代码 diff 不因假设性风险被截断。

## 2. 源码基线：已存在什么

| 位置 | 源码可确认的行为 | 对迁移的含义 |
| --- | --- | --- |
| 参考仓库 `main.go`、`action.yml` | GitHub Action 读取工作区 `patch` 或执行 `git diff`，默认分别请求单元测试、代码、扩展性、安全审查；支持自定义提示和最大 patch 字节数 | 可复用功能拆分与 PR 反馈形式；diff 获取与尺寸策略需要重做 |
| 参考仓库 `github.go` | 将文本写为 PR 评论，或将模型 JSON 直接用于行内 Review；Review 事件固定为 `REQUEST_CHANGES` | 可复用行内建议的用户体验；需要增加结果校验与明确的 Review 策略 |
| 参考仓库 `main.go` | “单元测试”是模型文本或建议评论，没有创建测试文件、运行测试和绑定 CI 结果 | 实际补测试应进入 DeepAuto 代码任务流程 |
| DeepAuto `packages/contracts/src/capability-registry.ts` | 当前只登记 `repository.change-pr.v1`，允许创建分支和 PR | 现有能力可承载“修改代码时补测试”；PR 审查需新增独立能力 |
| DeepAuto `.github/workflows/deepauto-execute.yml` | Codex 在工作分支改代码，退出后由 workflow 提交并创建 PR | 可在创建 PR 前加入测试缺口与检查结果的结构化记录 |
| DeepAuto `.codex/review-protocol.md`、`scripts/review-plan.ts` | 本地交付前按改动路径选择通用及执行安全审查角色 | 保留这层审查；PR 发布后的反馈是新增能力 |
| DeepAuto `.github/workflows/validate.yml` | PR CI 有 lint、类型、构建、单测和集成测试入口 | CI 结果是测试是否通过的独立证据，不能被 AI 意见替代 |
| DeepAuto `packages/github/src/pull-requests.ts` | 现有 PR inspector 只取得 `isFork`，没有完整 PR diff、head SHA 或 Review 发布能力 | 需要扩展 GitHub 适配器，不能把现有 inspector 当成审查实现 |

以上是静态源码事实，不代表新能力已经实现或运行成功。

## 3. 最终流程

### 3.1 代码任务：实际补测试并交付 PR

```text
已授权代码任务
  → 现有 repository.change-pr.v1 创建工作分支
  → Codex 读取相关源码与已有测试，完成代码修改
  → 读取当前分支相对基线的完整 diff
  → 列出需要新增或调整的可观察测试场景，并实际修改测试文件
  → 运行仓库规定的适用检查，记录命令、退出码和未运行原因
  → 按现有交付前审查协议处理阻塞项
  → 创建 PR，交由该仓库自己的 CI 验证提交 SHA
```

测试判断按行为和风险进行：优先保护鉴权、状态转换、幂等、不可逆副作用、数据转换和已复现缺陷；不以“每个新函数都要一条单测”作为机械规则。模型未能生成可运行的测试时，应说明缺口和原因，不能把建议当作已落盘的测试。现有工作流中的“Run the relevant project checks when practical”需要具体化为结构化的命令、结果及跳过原因；PR 回执分别显示 Agent 本地检查和仓库独立 CI 的状态。

### 3.2 PR 审查：完整 diff、可定位反馈

```text
PR opened / synchronize / reopened / 人工请求审查
  → Gateway 验证 GitHub 事件并解析权威仓库与 PR 身份
  → 校验 WorkspaceRepository、GitHub App 安装及审查准入
  → 固定 PR base/head SHA，创建一次审查 Execution
  → 只读执行器取得完整文本 diff 和变更清单
  → Agent 分文件检查 diff，并按需读取源码、调用方和测试
  → 输出结构化审查结果与逐文件覆盖记录
  → 服务端验证文件路径、行号、提交 SHA、内容类别和重复发布键
  → 使用独立的发布步骤写入 PR 总评与行内建议
  → 记录发布结果；若 PR head 已变化，标为过期并审查新提交
```

审查可覆盖测试缺口、代码正确性、安全边界、扩展性和维护性。输出应区分阻塞问题、非阻塞建议、无需动作，以及“未审查完成”。一个 PR 可以没有问题；这不等于自动批准合并。行内建议可以使用 GitHub suggestion 形式，但只有建议的文件和行确实属于固定 head SHA 的 diff 时才发布。对同一 `repository ID + PR number + base SHA + head SHA + review version` 建立幂等键，避免 webhook 重投或手动重试产生重复评论；base 变化也会形成新的 diff 与审查记录。

新审查能力建议登记为独立的 `repository.review-pr.v1`，使用只读 checkout/模型阶段。GitHub App 的短期仓库读取权限用于取得 PR；评论或 Review 写权限仅交给模型退出后的发布步骤，不能传给模型进程。只读审查可支持 fork PR：从 base 仓库取得 diff、在不执行 PR 代码的环境中分析，再向 base 仓库 PR 发布意见。当前针对代码执行入口的 fork 拒绝规则不能直接套到这条只读流程。

## 4. 实施切分与具体改动位置

| 顺序 | 交付内容 | 预计改动位置 |
| --- | --- | --- |
| 1 | 定义审查输入、逐文件覆盖、发现项、测试缺口、检查结果和终态；区分 `completed`、`incomplete`、`failed` | `packages/contracts/src/`、`packages/contracts/src/capability-registry.ts` |
| 2 | 增加 PR 元数据、base/head SHA、完整 diff 获取和 Review 发布 API；固定提交并校验行内位置 | `packages/github/src/`，沿用 GitHub App 安装令牌机制 |
| 3 | 接入 PR 事件或显式审查命令，完成来源验签、成员/仓库授权、去重和待执行审查 Execution 创建 | `apps/gateway/src/`、`packages/db/`；Worker 在第 4 步开始领取记录 |
| 4 | 增加独立只读审查 workflow/执行器：读取完整 diff，逐文件审查并返回结构化结果；模型进程不持有发布凭据 | `.github/workflows/`、`packages/runner-manager/src/`，以及相应 callback 合约 |
| 5 | 在现有代码任务中加入完整改动检查、测试缺口判断、实际测试文件修改及检查结果记录 | `.github/workflows/deepauto-execute.yml`、代码任务 Prompt 资产、结果收集逻辑 |
| 6 | 发布 PR 总评及行内建议；实现 head SHA 变化和重复事件处理，并展示 CI 与 AI 结论的区别 | `packages/github/src/`、Gateway/Worker 回执与审计路径 |

实现中应沿用 DeepAuto 现有的 Execution、Attempt、OIDC/callback、仓库 allowlist 和 PR-only 交付机制。新增审查能力不得借用 `repository.change-pr.v1` 的写代码权限，也不得让调用方提供的内部 ID 决定其可访问的仓库或 Execution。发布 Review 是受控外部副作用；失败后按已记录的发布状态处理，不盲目重复写入。

## 5. 验收标准与结果

表中“当前结果”按执行进度更新。本地检查通过不等于实际 GitHub PR、模型审查或远端 CI 验收通过。

| 编号 | 验收场景与判据 | 当前结果 |
| --- | --- | --- |
| A1 | 超过 10,000 字节、跨多个目录的 PR：审查覆盖清单包含所有文本变更文件；模型可继续读取完整 diff 和相关文件 | 完整 diff 超过 10 KB 的定向单测通过；跨目录与模型实际读取待 PR 验收 |
| A2 | diff 超过单次上下文：分段审查最终覆盖全部文本变更；无法完成时返回 `incomplete`，不输出“全量通过” | 结果契约和本地单测通过；大 PR 的实际分段模型运行待验收 |
| A3 | 二进制、子模块或无法解析的变更：明确列入未审查内容，结果不冒充完整覆盖 | 二进制与覆盖契约单测通过；子模块和实际工作流待验收 |
| A4 | 普通代码改动：Agent 在分支上实际新增或修改必要测试；PR 中可看到测试文件和对应行为，项目检查记录真实命令与退出码 | 后置检查单测及检查结果持久化集成测试通过；实际代码任务 PR 待验收 |
| A5 | 缺测试、测试失败或 CI 未运行：PR 回执分别显示 Agent 建议、实际检查与独立 CI 状态，不把三者混为成功 | CI 未报告/读取不完整的单测通过；三类回执在实际 PR 上待验收 |
| A6 | 审查发现项：总评与行内建议指向固定 head SHA 的真实变更路径/行；无效位置被拒绝或降级为明确的总评 | 固定 head、错误行号拒绝和总评降级单测通过；GitHub API 实际发布待验收 |
| A7 | PR 更新后审查旧 SHA、事件重复投递或发布重试：旧结果不会写到新提交；同一审查不会重复刷评论 | 事件去重集成测试、固定提交和可信机器人 Review 回查单测通过；发布并发与网络不明结果待实际验收 |
| A8 | 已授权仓库的普通 PR 与 fork PR：只读审查可完成；未经授权的仓库/成员/安装关系被拒绝 | 第 4 步已写入 Worker 重新核对成员与仓库、独立只读 workflow 及 OIDC 绑定；fork 运行尚未验收 |
| A9 | diff 包含实际凭据或真实用户数据：相关内容不进入模型、日志或 Review；任务报告未完成与受影响范围 | 第 4 步已写入敏感片段排除和未审查记录；识别覆盖率与真实样本尚未验收 |
| A10 | 模型超时、JSON 无效、GitHub 发布失败：终态可追踪且不会报审查成功；已经发生的发布不会被无界重复 | 回调与发布回查相关单测、集成测试通过；真实超时和发布故障待验收 |
| A11 | 新能力的本地和 PR 验证：适用的单测、集成测试、workflow 检查与两层代码审查完成，并取得对应提交的 CI 结果 | 最新单测 160 项、类型检查与构建、workflow 边界检查通过；此前隔离集成测试 46 项通过。两轮审查后仍有阻塞项，PR 与远端 CI 尚未执行，A11 未通过 |

## 6. 本轮交付记录

以下第 1 至第 6 步条目保留各步完成时的验证状态；本地验证的最新结果见本节末尾及上方验收表。

- 已完成：对参考仓库和 DeepAuto 当前相关源码进行静态对照，确定迁移目标、执行流程、改动位置与验收矩阵。
- 已完成：将“完整 diff 可供 AI 审查”写成明确功能要求；不沿用参考仓库的整包字节限制。
- 第 1 步已写入代码：`packages/contracts/src/pr-review.ts` 定义审查对象、逐文件覆盖、发现项、测试缺口、检查结果及 `completed`/`incomplete`/`failed` 终态；`capability-registry.ts` 定义只读 PR 审查策略结构。新能力尚未注册，以免在 workflow 和授权链路落地前被派发。
- 第 1 步已添加契约测试：覆盖变更路径重复、覆盖清单缺项、未读文本 diff 冒充完成、未完成原因和检查退出码；测试尚未运行，不能记为通过。
- 第 2 步已写入代码：GitHub 适配器读取 PR 的 base/head SHA 与仓库 ID；从本地 checkout 按 merge-base 读取完整 diff，识别文本、二进制、子模块及重命名，并计算变更行区间和 diff 摘要；Review 发布 API 在写入前复核 PR 和 diff，且将评论绑定到固定 head SHA。它目前只是适配器 API，尚未接入自动入口。
- 第 2 步已添加定向测试：覆盖超过 10 KB 的 diff、二进制文件、重命名、fork PR 的受限令牌与 Review 请求、旧 head 和错误行号拒绝；测试尚未运行，不能记为通过。
- 第 3 步已写入代码：选择显式 PR 评论命令 `@deepauto review` 作为首个入口；现有 webhook 先验签，再验证成员和启用仓库，之后才用 GitHub App 读取 PR 元数据并核对 base 仓库 ID。新增 `PrReviewExecution` 持久化 `PENDING` 状态、base/head SHA、请求者和仓库绑定，通过数据库唯一约束处理重复事件及同一 diff 的重复请求。此时不创建现有代码任务 Job，不调度 Worker 或 GitHub Actions。
- 第 3 步已添加隔离数据库集成测试：覆盖无效签名、签名后的授权 fork PR 请求、重复投递、PR 更新后旧 delivery 重放、同一 diff 的重复审查请求、未绑定成员、仓库 ID 不匹配，并确认只生成待执行审查记录。测试尚未运行，不能记为通过。Prisma Client 生成命令已执行，它只生成本地忽略的代码，不等于数据库 migration 或功能验收。
- 第 4 步已写入代码：Worker 从独立 `PrReviewExecution` 表原子领取 `PENDING` 记录，复核成员和仓库仍有效，并用固定 `deepauto-review.yml@main` 派发；派发结果不确定时留下待核查状态，不自动再次派发。已绑定 run ID 的审查由 Worker 只读轮询 GitHub 终态，若 workflow 结束却无有效回调则记录失败或超时。新增一次性 bootstrap capability、短期仓库读取和模型代理会话、专用 workflow OIDC policy、run ID/attempt 绑定、结构化结果回调和终态落库；回调与固定 workspace、成员、仓库、PR、base/head SHA 匹配并拒绝重放。
- 第 4 步 workflow 已写入：OIDC 领取短期 GitHub App 只读令牌以拉取固定 base/head 提交及 fork PR ref，读取完整 Git diff 和文件清单，按文件再按片段调用模型，暂存经筛查的相关源码供读取；每个变更文件都进入覆盖清单。审查专用模型会话不受现有代码任务的单次请求字节上限限制，超出模型上下文时继续分段读取。二进制、子模块、敏感片段或模型片段失败会进入未审查清单并形成 `incomplete`。模型进程只获得短期模型代理令牌，未配置 Review 发布凭据；Review 发布仍留在第 6 步。
- 第 4 步已添加隔离数据库集成测试和执行器单测代码：覆盖单次领取、错误/重放 capability、OIDC run/attempt 绑定、错误 SHA、重复回调及固定 workflow 派发。测试尚未运行。Prisma Client 已重新生成；数据库 migration 未应用。
- 第 5 步已写入代码任务 Prompt 资产：Codex 必须检查相对基线的完整 diff、列出可观察测试场景、实际修改必要测试，并在最终 JSON 中声明测试判断和 diff SHA-256；工作流独立核对声明。新文件由 `git add -N --all` 纳入检查，完整 diff 以流式方式读取和哈希，不设置整包字节截断。
- 第 5 步已写入独立后置检查：从真实 diff 统计生产代码与新增/修改测试文件，区分已改测试、不需要测试、缺少测试和未完成判断，并保存经敏感内容筛查的可观察测试场景及例外/缺口原因；在隔离的无 GitHub/OIDC 凭据环境中运行可用项目检查，记录实际命令、退出码或未运行原因。失败检查或未解决测试缺口会使回调失败；若代码已交付为 PR，回调仍保留 PR 引用，不把失败说成通过。即使 GitHub Actions 终态为成功，缺失有效回调时也记为失败，不能推断本地检查通过。结果契约与 `Execution` 表新增结构化检查和测试判断字段，未把检查项当作独立 CI 或虚构测试用例数量。
- 第 5 步已为执行镜像加入固定 Bun 版本，供当前 Bun 仓库运行检查；新镜像需另行构建发布并更新 digest 后，远端 workflow 才能使用。已添加契约、后置检查和数据库持久化的定向测试代码，均尚未运行。Prisma Client 已重新生成；新数据库 migration 未应用。
- 第 6 步已写入发布协调：数据库原子领取已完成或未完成的审查结果，重新确认成员、仓库与请求者身份，并记录唯一 marker、发布状态、Review ID 与审计事实。Worker 在模型回调后的独立进程中用最小权限 GitHub App 短期令牌读取固定 PR 与完整 diff；发布前再次核对 base/head、diff SHA-256 和行内位置，无法定位的发现项进入带说明的总评。Review 写入使用单独的 `pull_requests:write` 令牌，模型进程不接触它。
- 第 6 步已写入重复与旧提交处理：发布前发现 base/head 改变时旧记录标为 `STALE`，为当前提交创建去重的待审查记录。发布前及结果不明确后，按 marker、固定 head SHA 和配置的 GitHub bot 用户 ID 只读回查 Review；不自动再次 POST。结果不明保留 `UNKNOWN` 或 `CLAIMED` 供回查；发布成功保存 Review ID。Worker 的 `GITHUB_BOT_USER_ID` 现在是必填配置。
- 第 6 步已写入三类证据回执：AI 审查覆盖与发现、本地 Agent 检查、固定提交的独立 GitHub Checks 在 Review 总评中分开显示；代码任务创建 PR 时将测试判断、真实检查命令/退出码和“独立 CI 待运行”写入 PR body。独立 CI 后续结果以 GitHub Checks 为准，创建时不虚构成功。
- 第 6 步已添加 Review 回查、CI 未报告/分页不完整和无效行内位置降级的定向测试代码，未运行。Prisma Client 已生成；数据库 migration 未应用。
- 2026-12-08 本地验证：首次 `bun run test` 因 workflow 超时 45 分钟与能力注册表 15 分钟不一致而停在预检查，已将注册表同步为 45 分钟。首次单测随后因旧 `dist` 缺少新导出而停下；先构建后重跑通过。首次类型检查发现第 6 步测试夹具缺必填身份字段，补齐后重跑通过。最终 `bun run build`、`bun run typecheck`、`bun run test` 均通过；单测 154 项，隔离 PostgreSQL/Redis 集成测试 46 项通过。集成测试在隔离数据库中成功应用全部 21 个 migration；测试容器已清理。未对开发或生产数据库应用 migration。
- 2026-12-09 交付审查：按 `bun run review:plan -- origin/main` 执行两层审查。首轮发现独立 CI 误判、否定读取语句仍触发私有资源预读取、手机号进入模型或回执，以及 PR 正文缺少测试说明；已作局部修复。第二轮通用代码审查仍指出独立 CI 未绑定指定 workflow run；第二轮执行安全审查仍指出部分否定读取语句和数据库连接串、Bearer 凭据过滤缺口。随后已将独立 CI 查询改为绑定 Validation workflow run、固定 PR/base/head 及 run ID 下三个必需 job，并补合成 merge SHA 的定向测试；另补否定读取与凭据过滤的定向修复和测试。这些第二轮后改动尚未获得协议允许的通过结论。
- 2026-12-09 最新本地验证：`bun run test` 共 160 项通过；`bun run typecheck`（含构建）、`bun run lint`、`bun run check:workflow-boundary`、`git diff --check` 通过。此前隔离集成测试 46 项通过，最新审查修复后未重跑集成测试。根据 `.codex/review-protocol.md`，两轮复审后仍有阻塞必须交仓库维护者或指定安全负责人处理，不继续自行发起第三轮复审。用户随后明确授权推送功能分支；PR 尚未创建，远端 CI 尚无结果。
- 尚未验收：实际 GitHub PR 发布、远端模型审查、远端 CI、workflow 检查及交付前两层代码审查。以上本地通过结果不能替代这些验收。
- 未触碰：工作区已有的其他未提交修改。
