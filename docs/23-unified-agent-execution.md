# 统一 Agent 执行基础

第二阶段将已授权 Job 的派发、进度查询、对账和取消接到同一个 Worker 执行器目录。准入仍由各业务入口决定。队列只传递标识，执行依据来自数据库。本文描述代码和切换条件，验收结果由独立报告记录。

## 执行约定

策略唯一来源为 `packages/contracts/src/capability-registry.ts` 的 `registeredExecutionCapabilities`。同目录 `execution-profile.ts` 只补充运行时绑定。每个 Run 的完整标题必须等于表中前缀、一个 ASCII 空格和完整 executionId 的拼接。工作流时限取实际执行 Job。

| 能力 | 来源及依据 | 工作流与时限 | Run 标题前缀 | 权限、结果协议与交付 |
| --- | --- | --- | --- | --- |
| `codex.smoke.v1` | INTERNAL，专用工作区和合成编号 | `codex.yml`，10 分钟 | `DeepAuto Codex smoke` | 只读、无工具，`codex-smoke-result.v1` 严格核对本轮 `42 \| <reference>` |
| `codex.feishu-qa.v1` | FEISHU，`CODEX_FEISHU_QA` | `deepauto-feishu-codex.yml`，10 分钟 | `DeepAuto Feishu Codex` | 只读、无工具，`codex-feishu-result.v1` 受理后由 Worker 回原消息 |
| `codex.feishu-agent.v1` | FEISHU，分诊后需要参考资料的项目问答 | `deepauto-feishu-agent.yml`，10 分钟 | `DeepAuto Feishu Agent` | 只读 Skill 和命令说明，`codex-feishu-agent-result.v1` 按轮次回原消息 |
| `codex.feishu-office.v1` | FEISHU，`CODEX_FEISHU_OFFICE` 和独立办公策略 | `deepauto-feishu-office.yml`，10 分钟 | `DeepAuto Feishu Office` | Runner 只读，`gateway-feishu-office`，`codex-feishu-office-result.v1` 按收据或专用回复交付 |
| `repository.analyze.v1` | FEISHU，`REPOSITORY_ANALYSIS`、固定提交和预算 | `deepauto-analyze.yml`，35 分钟 | `DeepAuto analysis` | 只读，专用代理校验预算与证据，`repository-analysis-result.v1` 按分析协议保存报告 |
| `repository.change-pr.v1` | GITHUB 或 FEISHU，授权仓库、主体及适用的确认计划 | `deepauto-execute.yml`，45 分钟 | `DeepAuto execution` | `workspace-write`，`execution-result.v1`，代码仅通过 PR 交付 |

前四类固定仓库 `liaowenjie15/DeepAuto-Agent`、数字 ID `1423344804`、`refs/heads/main`、`workflow_dispatch`、首次 `run_attempt=1`。每条工作流独立核对 audience 和完整 workflow_ref。分析和代码沿用服务端仓库配置与 `deepauto-actions`，完整 workflow_ref 和协议各自校验。独立 PR Review 使用 `PrReviewExecution` 和 `deepauto-review.yml`，GitHub Automation 中只有[已固定开发目标的飞书群聊请求](./21-feishu-github-oauth-codex-pr-automation-design.md#63-飞书群聊链接开发)进入统一代码执行，其他记录仍按原入口处理。

## 生产调用图

以下文件名分别相对 `apps/gateway/src`、`apps/worker/src` 和各包的 `src`。

```text
内部 enqueueCodexSmoke / Gateway 现有 SDK 与 Webhook 入口
  ├─ lark-ingress → createOrGetLarkMessage → Worker 分诊 → advanceLarkResponder
  ├─ lark-ingress → admitFeishuCodex → createOrGetLarkMessage（办公试点）
  ├─ createLarkRepositoryAnalysis / createAuthorizedLarkJob
  └─ dispatcher → createOrGetInvocationJob
       ↓ 各自在原准入事务中使用 invocationJobData + enqueueInvocationJob
PostgreSQL → JOB_ENQUEUE（首次 queueSequence=0）→ BullMQ { jobId }
       ↓ github-actions-worker-runtime → github-actions-queue-processor
executeQueuedGitHubActionsJob → getQueuedExecutionJob → queuedScopeFailure
       ↓ tryClaimConversation → isJobAtConversationHead
resolveQueuedExecution → router.forQueuedJob → 仓库、任务关联及实时授权复核
       ↓ startQueuedJobExecution → 抢占 Job → verifyClaimedExecution
JobAttempt + Execution + callback claim 同一事务提交
       ↓ transferConversationClaim → 选定的 executor.start 一次
Actions → Gateway 工作流身份验证 → 领取、会话、专用回调
       ↓ 原协议结算 Execution / JobAttempt / Job
释放 Outbox → 按所有者释放会话 → 对应能力的结果交付

worker-bootstrap.startWorkerRuntime → createWorkerExecutionRouter → createExecutionRouter
  ├─ execute-job → forQueuedJob
  ├─ github-actions-execution-reconciler / lark-progress-runtime → forBoundExecution
  └─ execution-control → forControl → 复用 forBoundExecution
```

- 目录启动时检查能力集合、重复项、工作流和适配器。前四类保留独立的受限 GitHub 请求控制器。代码和分析的查询、取消也使用相同的请求限制，每请求最长 15 秒，拒绝重定向并保留更早的取消信号。分析使用专用适配器。业务开关只限制适用的新任务。
- `packages/db/src/queued-execution.ts` 让预检和抢占后的事务重读使用同一投影。按原 Job、轮次、会话、Invocation、仓库、来源、策略和身份关联比对。事务内复核启用仓库、成员与适用的 OAuth 绑定。冲突抛出 `QueuedExecutionConflict` 回滚，仅对仍可领取的原轮次拒绝。数据库故障保留基础设施错误语义。网络请求在事务外进行。
- 普通 GitHub 评论从已验签的 `comment.user.id` 取得原作者数字 ID。Gateway 核实成员、仓库与当前 write、maintain 或 admin 权限，PR 评论还须通过同仓检查。准入事务将数字 ID 写入 `Invocation.githubCommentAuthorId`，数据库禁止修改或事后补填。按投递或评论去重时必须匹配原作者。登录名只用于定位协作者，权限响应必须匹配原数字 ID。
- Worker 预检要求活跃成员当前仍对应原作者，再用原 ID 查询实时仓库权限。抢占事务重读原 Invocation，对匹配的成员和启用仓库加共享行锁至提交。已重绑、已失权或缺失证据时拒绝派发。事务内冲突会回滚 Attempt，再按原 Job 和原轮次记录拒绝。飞书代码任务须校验 OAuth 绑定、角色和相应的原消息、确认计划或链接授权快照。
- 同一会话非队首或锁被占用时延后。移交失败走 `settleExecutionDispatchFailure`，不对外派发。锁按本次临时所有者或原 executionId 释放。`executeQueuedJob` 仍只服务独立的本地 Harness。

## 飞书本人授权的办公检索

本地只读检索与远端 Codex 办公试点是两条独立路径。完成本人授权后，聊天 Worker 在同一事务里固定授权版本、登记唯一运行记录、首卡意图和审计。主消息仍占用原会话顺序，聊天循环已可领取其他会话。只有已交接的消息退出普通处理和正文超时扫描。等待授权不占执行槽，恢复后按恢复时刻排队。

运行记录是调度依据，消息仍是处理和交付结果的唯一依据。Redis 只唤醒已提交的消息和代次，发布失败由数据库补扫恢复。领取时在成员锁内核实身份和并发数，用数据库时间校验租约。换代、停止与发送均锁定原消息。旧执行者不能续命、登记下一步或领取正文。只有确认没有发送、没有未决操作和补充消费歧义且仍有预算时，才允许因失联或明确的临时拒绝有限换代。重建必须重新读取，不能重置已耗预算或放宽私聊限制。

先安排所需来源的入口查询，再查正文或下一页。批次切换时只在内存中保留有出处的事实、冲突和待查事项。查询前审计表示尝试，只有配对的结果记录可以说明查空、成功、失败或超限。排查时按原请求和代次关联领取、操作序号、步骤结算、收尾原因、发送权及通知回执。总截止含排队和退避，检索截止与最终交付分开。进入收尾后禁止继续扩展查询。具体上限见[办公检索预算](../packages/contracts/src/lark-office-read.ts)。

仅原发起人可在原群话题再次明确 @，或在私聊回复原问题、已确认的状态卡来补充。取件与最后查空关窗和入站共用原消息锁。缩小范围必须丢弃不适用的材料，不能消除已经产生的投递限制。只有得到采用补充的有效结果才确认消费。无法确认的补充不重放，未纳入的补充不转成下一条任务。

状态、停止和授权管理独立于检索槽。停止命令绑定受理时的本人任务和代次。先停止则禁止后续读取和发送，先领取发送权则只结算该次投递。正文确认送达才可保存[短期引用](./18-feishu-data-governance-retention-design.md)或提示已私发。执行中断且结果不明与已发正文未获回执分别记录。两者都不自动重跑。进度和终态由独立通知循环按确认的原卡锚点更新，未知回执不能作为重新建卡或补发正文的理由。

升级前先停旧版领取并核对在途状态。旧版普通超时扫描不认识办公租约，必须在迁移后使用同版本 Gateway 和 Worker。回退先停新受理，保留已登记任务的状态和停止入口。核对无活跃租约、无等待正文发送的任务，保留未决投递和增量表，再回退程序。历史终态不回填，不批量重排。

## 飞书普通问答的运行中补充

本地普通文字问答和已协商补充协议的飞书云端 Codex 问答可以接收补充。群内同话题需再次 @，允许其他有权限的成员补充。私聊直发始终独立，只有明确回复本人原消息或可信关联卡片才定位原任务。精确回复优先，旧目标不改投同话题的新任务。反馈调查和专用工具路径的归属观察不产生投递权限。已进入仓库分析或代码开发的任务遵循下方各自的规则。

每条补充保留自己的身份和首次受理结果，正文只存一份。补充不进入独立任务队列，也不能替发起人授权、确认、取消或写入。取件时按入站顺序复核成员和会话，跨模型调用不持锁。

本地 Worker 仅在已进入无工具、无私人资源的文字问答后开放接收。入站、取件和查空关闭都锁定原消息。模型下一步成功回答后才确认该步消费，沿用原问答的步数与超时预算。

云端原问题受试点成员、聊天范围、纯文本安全和可选问句清单限制。入站事务先处理运行中补充。即使命中清单，已归属到原任务的补充也不再独立分诊。只有新版工作流和 Gateway 在首次领取时共同确认支持，才对该次执行开放补充。旧工作流保持单次问答。补充限普通安全文字，无需命中预设。入站、代理取件和终态处理先锁同一个 Job，防止取消或关窗与补充并发时错投。

云端代理从落库原题和当前有效的补充构造用户输入。签发会话不算取件，补充正文不进入工作流参数、会话回执或审计。第一版通过校验后，在同一事务中检查新增补充并关闭接收。存在有效新增时，在同一个 Run 和执行尝试内再生成一次，重新核对并带入全部有效补充，两轮共用原有时限。仅对应最终轮次的成功回调能确认消费。第二轮失败时不交付第一版。关闭试点后，已授权的原题仍可收尾，尚未领取的补充停止投递。

收件表情仅表示已收到，最终只向原问题交付一次。未读或明确未投递的补充在原补充消息下提示未纳入。无法确认结果时提示不确定，取消和失联回收遵循同一规则。两种情况都不自动重放或另起任务。

## 飞书仓库分析的运行中补充

普通分析、显式续接、附件转分析和反馈群转分析统一在受信工作流首次绑定并协商协议后接收补充。旧执行保留单轮分析。沿用上方的群话题、私聊回复、幂等和收件规则。补充只允许普通安全文字，不能扩大仓库、提交版本、工具权限、预算或时限。反馈群的原始授权和脱敏交付规则不变。

入站固定原任务、当前执行和补充者自己的 GitHub 绑定版本。选材、模型调用和续接使用前，独立查询补充者的实时仓库权限，事务外查询再锁原任务复核。选材只传检索词，不确认消费。文件一经选定，两轮共用同一份材料，证据不足的要求须在结论中说明未覆盖范围。只有明确续接才按原分析链恢复已纳入且仍有权限的要求，不将补充写回原问题。

第一版通过校验后原子检查新增补充并停止接收。存在有效新增时，在相同运行内最多再生成一次，按最终轮次核对回调，合计模型用量，只交付一个版本。仅当第二轮向模型发出请求前由服务端明确判定本次分析的模型额度不足时，保留已校验的首版。额外提示须等待首版报告或脱敏结论实际送达。受限卡片、上游异常、取消、失联与不确定结果都不能作为首版已交付的依据。

## 飞书代码开发的运行中补充

普通聊天发起的代码任务、已确认的执行方案、群内仓库链接和已有 PR 链接共用原执行。沿用上方群话题和私聊回复规则。私聊直发仍是新请求，进度文本与方案回执文本仅在群话题中用于定位。命令、附件、文档评论、GitHub 评论、纯评审和合并卡片保留独立入口。

只接收同一开发目标的安全文字。重复指定当前目标时去掉链接，换仓库、目标类型或 PR 时提示另起话题，原任务继续。已确认方案只接受能明确判断不扩大范围的约束或对应测试，其余提示原发起人重新确认。收件表情只代表收到。每次取件复核补充者自身的绑定和仓库权限，未纳入或无法确认的消息单独提示，不重放、不开新任务。

同一个 Run 和临时 Codex 会话共用原有 45 分钟。只信任受控工作流复制并经 CLI 核对来源与摘要的 Hook。工具执行后按间隔查询，结束前必须再查。Hook 只带有序批次标记，代理在核对执行、轮次和身份后才将正文作为用户数据送入模型。上游接收和本轮结束均已确认才记为已纳入。若复核期间又收到补充，重新读取当前快照，最后一次查空和关闭接收在同一把任务锁下完成。

关窗及实际交付前复核发起人与已纳入的补充者。已使用的要求无法继续核实权限时停止交付。取消和一次性交付授权争用同一把任务锁，授权发出后不再受理取消。只向原消息交付一次结果，已协商的运行失联或失败由原执行对账，不按普通租约过期重新派发。

升级先应用数据库迁移，再更新 Gateway 和 Worker。受信工作流合入默认分支后，双方才能在首次领取时协商补充协议。已有执行不会中途开窗，已固定目标的群聊链接任务缺少新协议时停止。

## 飞书项目问答的准入与分诊

Gateway 先核对 SDK 事件、领导租约、应用、租户、工作区、活跃成员与会话范围。控制命令、附件、办公授权和预留操作、仓库分析、GitHub 请求及运行中补充优先。分诊限试点本人在指定准入群明确 @ 或私聊发出的安全纯文本。Gateway 仅在原消息上登记分诊资格，绑定首次受理的身份、会话、消息和正文。重投先复核原身份，不重做已提交的路由决定，不回填旧消息。落库结果不明时向 SDK 报告失败，不主动重放。

Worker 沿用普通消息的会话顺序和领取。分诊期间普通回执循环不发第二次表情。只有首步选择了唯一合法表情，才领取发送并进入第二步。传输结果不明时表情记为未知，不改变派发权限。明确排除的非项目请求可在原领取内进入原有处理器。分诊不确定、步骤或参数错误、调用失败、授权失效时停止并记录原因，不尝试旧业务，也不创建其他运行方任务。领取后进程失联按原消息超时规则结算未知，不重新分诊。

派发在消息锁内复核正文绑定、成员、群范围、会话、取消、授权仓库和未执行状态。同一事务将原消息转为问答，固定能力和思考强度，在原 Invocation 上创建唯一 Job、初始 Outbox 和审计。只有事务提交后才能显示已排队。派发回执丢失不得把已转交的消息改成失败。问答代理使用服务端指定模型，关闭上游存储。历史问答保留原有默认强度和无工具约束。

### 项目问答的执行 Agent、Skill 与 MCP

仅凭当前消息即可回答的问题沿用无工具问答。涉及本项目飞书接入用法时，分诊可建议只读 Agent。两者共用消息类型、派发、补充和结果交付。工具权限随 Job 策略冻结，工作流身份、会话与回调协议独立，禁止在失败后换路重发。排查先看 Job 的能力和原 Run，再看对应 Attempt 的工具审计。选中 Agent 不代表用过工具。

执行 Agent 自行决定是否查阅说明。Gateway 与本地办公检索共用打包的 Skill 和只读命令定义。MCP 只能查阅这些说明，不能执行命令、读取真实资源或接受调用方指定的身份。Runner 与办公工作流共用临时只读 Codex 运行环境的装配逻辑，各自创建独立进程和工具集。分诊模型接触不到这些工具。

Gateway 只向上游提交服务端声明的工具、落库的用户输入和本轮已经核对的调用与结果。每次查阅在原任务锁下复核执行、身份、轮次及额度，审计只保留关联信息、工具名、顺序与摘要。续轮必须按顺序匹配完整结果，工具记录与续轮记录成对出现才允许再次查阅、关窗或成功回调。续轮记录仅表示获准提交给上游。工具往返期间新增的补充留到下一轮，下一轮重新构造输入，不能继承前一轮的工具记录或会话凭证。

办公试点单独校验操作、目标和策略摘要，可在入站事务直接创建办公 Job。办公授权与问答分诊互不授予对方的能力。

## 旧任务与可信绑定

- 新 Job 只从明确的已登记 ID 和允许来源生成 v1 快照。无 ID、未知能力、来源不符、hash 或内容不符均拒绝。运行时绑定不进入持久化策略，原规范化与 hash 算法保持不变。
- 排队的飞书问答、办公和分析要求策略与当前登记值一致。smoke 和代码只允许经校验的同版 owner 元数据差异。Execution 继承事务内匹配的原快照。合法旧任务不会被重写为新策略。
- 历史普通 GitHub 评论若缺少原作者数字 ID，排队或重试时按 `EXECUTION_AUTHORITY_DENIED` 拒绝，不从当前账号、登录名或飞书绑定回填。已启动的任务按原记录收尾，不重新执行试点准入。`packages/db/src/execution-binding.ts` 核对原 Execution、Job、当前 Attempt、来源、仓库、策略和业务关联。缺失或错误绑定停止外部控制。
- 历史空能力仅供原代码执行查询和收尾。必须符合 `codeExecutionCapabilityWhere` 及目录内的来源、锚点、Job、仓库和关联证据。空策略不能夹带残余 hash 或策略内容。内部、问答、办公、分析、独立 Review、Automation 和未知非空能力不能使用此兼容路径。

反馈群中的 Actions 链接仅提供定位线索。按[反馈群权限规则](./02-feishu-permission-scopes.md#反馈群免--与只读调查)核实发起人后，须在开发与分析执行、独立评审执行两类记录中唯一匹配原绑定。省略轮次时沿用数据库保存的原轮次。明确给出的轮次必须与原绑定相同。已失败的尝试即使有后继也只读原运行，历史查询不授予取消、重新派发或结算资格。

查询只向受信仓库申请 Actions 读权限，核对运行编号、轮次和由执行标识生成的完整标题。失败定位和指定步骤核对仅使用该轮的任务与步骤元数据。指定目标无法核对时停止，普通运行缺少完整步骤证据时仅展示能核实的状态。收尾异常与主流程失败分开，工作流结论、业务结果和评审发布状态独立展示。禁止读取日志、拉取产物或将命令、原始名称、评审正文及运行标识送入模型和群卡片。用于交付复核的引用随原回执加密保存，换绑后禁止展示原结果。

## Gateway 与会话

`execution-identity.ts` 从受信配置和执行规则生成校验条件。`gateway-bootstrap.ts`、`app.ts` 与 `repository-analysis-routes.ts` 保留签名、issuer、audience、仓库与数字 ID、workflow_ref、ref、事件、Run 和 attempt 核对。领取、会话及回调仍须匹配数据库中的原任务。分析和通用回调各自使用原 schema。

第一阶段的受限监听器仍按 `actions-ingress.ts` 的方法与路径白名单工作。smoke 和问答使用 `/github/actions/executions/:executionId/...` 与 `/codex/proxy/v1/responses`。保留读体后复核、SSE、取消、上游状态和 120 秒空闲窗口。项目问答的说明查询使用[独立的受限路径](22-local-actions-gateway.md#路径与授权)。办公工具只在原办公配置完整启用时使用同一 Gateway runtime 的 230 秒路径。分析使用 `/github/actions/analyses/:executionId/...` 和 `/codex/analysis-proxy/v1/responses`。分析与代码仍走原主入口，两个专用地址与 `DEEPAUTO_GATEWAY_URL` 含义不变。

问答由 `acceptCodexFeishuCallback` 受理后交付。办公保留工具操作去重、写入收据、未知状态和 Gateway 专用回复。私聊受保护内容仅在原成员、当前用户 OAuth、唯一指定资源、范围、大小与审计均通过时供本次回复在内存使用。禁止机器人兜底、截短后提交、记录正文或重复交付。

## 失败与恢复

| 观察点 | 处置 |
| --- | --- |
| `UNKNOWN_CAPABILITY`、`INVALID_SNAPSHOT`、`SOURCE_DENIED`、`INCOMPATIBLE_POLICY`、`UNAVAILABLE_CAPABILITY` | 核对登记表、来源、冻结策略和该能力配置。拒绝新执行，不新增 Attempt |
| 派发响应不明 | smoke、分析保留原执行等待领取或过期。问答与办公只将已知 HTTP 400、401、403、404、422 视作明确拒绝。代码派发失败只有在未领取时才能结算，已分类的临时基础设施错误按原上限最多自动重试两次，已提交取消意图时禁止重试。禁止手工补发 |
| 未绑定 Run | `retry-outbox-publisher.ts` 扫描未领取过期。保留取消意图，无权从列表、标题片段或时间推测 Run |
| 已绑定 Run | 只读查询指定已保存的 Run 和轮次，校验完整标题、Run ID 和轮次。前四类只允许第一轮。GitHub 成功仍需有效业务回调，过期后确认原轮次成功但无回调时按 `FAILED / CALLBACK_REJECTED` 处理 |
| 取消与释放 | 控制队列消息只取 `outboxEventId`。前四类取消只读状态。代码和分析先读原轮次，确认最新轮次仍为原绑定且可取消后，原子占用 `DISPATCHED / RESERVED`。取得写授权后再查最新轮次、完整标题和可取消状态，最后复核本地取消权 |
| 取消控制重入 | 发送资格与只读对账次数分开。普通重入只查原轮次。仅同队列、同任务发生停顿恢复且能证明尚未进入发送阶段时，接管者才可重新核验并竞争发送资格 |
| 取消结果不明 | 一旦进入 `SEND_STARTED` 就禁止补发。受理响应只表示请求获受理，业务终态仍须通过原回调或原轮次对账确认。历史 `DISPATCHED` 缺少发送阶段，保留原值，只读对账 |

`settleExecutionDispatchFailure` 在原事务中按 Execution、Attempt、回调资格和原领取凭证摘要复核。派发失败和首次领取对同一条 Execution 做条件更新。领取先提交时，即使已经读到未绑定状态，派发失败也必须回滚。延迟的 503 或断连不能消费回调、追加重试或提前释放会话。Worker 仅在派发失败结算提交后主动释放已移交的锁。失败先提交时原领取凭证失效，旧 Run 无法再领取。

### 取消的发送与对账

1. 首次占用按原请求、请求人、运行中的执行绑定、未消费回调和初读计数做条件更新。`dispatchBindingHash` 绑定控制事件、请求、原请求人、队列和执行快照。`dispatchStallCount` 记录占用时 BullMQ 已检出的停顿次数。两者均不包含队列锁令牌。普通重入可以递增 `attemptCount`，在 `RESERVED` 期间为发送者保留最后一次机会。
2. 生产消费者从 BullMQ 任务取得队列名、稳定任务编号和停顿次数，用本次处理的令牌确认仍持有租约。只有相同绑定、相同队列、停顿次数严格增加且仍为 `RESERVED` 才可接管。接管者必须重新执行原轮次和最新轮次查询、条件占用、写授权、最后远端查询及本地终检。普通重复入队、延后对账、失效租约或没有队列证明的占用都不能触发接管。
3. `confirmExecutionCancellationDispatch` 在最后一次远端查询后锁定原 Job，核对当前 Attempt、运行中的 Execution、Run 绑定、未消费的回调资格、原取消意图和占用记录。终检使用当前占用的停顿次数，独立于只读对账计数。只有成功把 `RESERVED` 改为 `SEND_STARTED` 并提交事务的消费者才可发送一次 POST。代码的合法完成回调可先将意图置为 `SUPERSEDED`，分析保留独立的回调规则。
4. 收到受理响应记为 `ACKNOWLEDGED`。发送后丢响应或收到错误时保留 `SEND_STARTED`。已占用但写授权或最后远端检查明确失败时记为 `ABORTED`。这些阶段都不能再申请发送。后续只对原轮次做有限对账。非终态对账默认上限 5 次，耗尽时计数、控制请求的 `FAILED` 和耗尽审计在同一事务提交。控制失败不消费业务回调，不释放会话，也不创建新 Attempt。

数据库事务内没有外部 HTTP。若进程在提交 `SEND_STARTED` 后、发送前退出，请求可能未送达，仍按结果不明处理。GitHub 仅提供整次 Run 的取消接口，最终检查与外部请求之间没有跨系统原子保证。

### 执行截止与会话释放

以创建执行的 T0 为起点，领取截止为 5 分钟。前四类回调和对账分别截止于第 17 和第 22 分钟。分析与代码保留 62 分钟远程租约和回调期限，另给 5 分钟只读对账时间。截止点由持久化的回调到期时间加 5 分钟计算，续锁、重跑和重启均不推迟截止点。

本地扫描独立于远端请求。到达对账截止点后停止续锁。原轮次仍在运行、状态未知、反复出错或查询挂起时，首次成功扫描会将该 Execution 记为 `TIMED_OUT / TIMEOUT`，Attempt 和 Job 记为 `FAILED`。该状态只表示本地等待超时，不能证明远端已停止。事务只消费一次回调凭证，记录 `execution.closed_without_callback` 和释放 Outbox。禁止自动重派。释放时只删除原 executionId 持有的锁。分析任务记录结束时间，不生成报告或新检查点，沿用原消息的未交付或取消回执。迟到回调与重复事件不得覆盖终态。

排障时在获准范围内按 Job → 当前 Attempt → Execution → Run 与 attempt → claim 是否消费 → 释放 Outbox 与交付状态核对。只记录脱敏关联编号、类别、状态和时间。不得输出原始请求、认证材料、消息内容、资源正文或完整策略。遇到错派或未知外部结果先停止新增试验，保存脱敏证据。

## 切换与回滚

1. 在独立隔离副本运行约定的基线、工作流、单元与集成验收。对比冻结的第一阶段完整快照。按每项能力的独立模拟控制器核对目录。保留独立的 `check:workflow-boundary` 和 `verify:capabilities`，后者通过 `scripts/execution-profile-checks.ts` 检查实际执行 Job、脚本及权限。
2. 联调使用同一版本的 Gateway 和 Worker，保留原配置、地址、队列与数据。先只读核对在途记录，在隔离环境观察原 QUEUED、RUNNING、取消与完成样本，再创建新样本。每个 Worker 只启用一条外部派发路径。真实维护窗口和每项外部动作需另行授权。
3. 回滚时停止新增试验，确认没有重复消费者，切回包含第一阶段全部源文件及对应配置的可恢复应用构建。保留数据卷、原 Execution、Run、Outbox、领取与交付记录。切换后先只读核对旧记录。禁止清库、改状态、重置锁、重放派发或回调。
4. P2-PR-02 新增迁移 `20261221090000_github_comment_author`。在获准的隔离环境中按新 schema 生成 Prisma 客户端，应用迁移后再启动同版 Gateway 和 Worker。旧记录保留空值。切换时避免旧消费者领取新任务，回滚保留新增列和不可变约束，旧版本不具备原作者复核能力。未新增工作流、队列、模型配置或全量准入开关。补充复验覆盖 R01～R08，准备 PR 前按仓库协议完成两层审查。
5. P2-PR-07 新增迁移 `20261222010000_cancellation_dispatch_phase`。在获准的隔离副本按新 schema 生成客户端，按迁移顺序新增枚举、三列和一致性约束。用新库及带历史取消请求的库分别核对。切换前停止旧控制消费者，确认旧进程不再发送，再启用同版消费者。保持控制队列名、前缀和稳定任务编号不变。回滚保留列、约束、在途状态和原始证据。旧版不识别新阶段，禁止新旧消费者并发、清空发送阶段、补填历史占用或人工重放取消。
