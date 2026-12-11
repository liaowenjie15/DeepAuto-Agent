# 任务 07：有边界的 Codex session 缓存与恢复

> 优先级：P2。状态：待实现设计；2026-12-09 根据当前源码整理。
> 本轮只创建文档，没有启用 session、修改代码/配置、读取用户 Codex 登录态或创建缓存。测试、构建、校验脚本与真实运行验证未执行。
> 本文细化既有 [C5 会话缓存方向](../git-tasks/later/05-runtime-session-cache.md)，不覆盖当前 `persistsSession: false` 的执行策略。导航见 [任务 01](01-feishu-task-control.md)。

## 1. 当前状态与缺口

[capability-registry.ts](../../packages/contracts/src/capability-registry.ts) 中 schema 和已注册代码修改策略均固定 `persistsSession: false`、`usesUserConfig: false`，不允许额外可写目录。

[deepauto-execute.yml](../../.github/workflows/deepauto-execute.yml) 使用独立 CODEX_HOME、受限环境和 `codex exec --ephemeral --sandbox workspace-write`，每轮建立新的执行环境；没有 threadId 映射、缓存工件或 resume 流程。

[runner-manager/index.ts](../../packages/runner-manager/src/index.ts) 提供通用 JSONL harness、取消信号和固定时限，但不是已接入的 Codex 持久化 session 适配器。现有会话锁保证执行归属，不保证恢复历史模型上下文。

当前不持久化是明确的隔离策略，而非遗漏一个参数。要启用恢复，必须同时解决身份绑定、缓存内容、工作区基准、凭据隔离、并发、取消和副作用确认。

## 2. bridge 的实现

| bridge 源码 | 实现方式 | DeepAuto 应如何处理 |
| --- | --- | --- |
| [src/codex.ts](../../../feishu-codex-bridge/src/codex.ts) `ChatSession` | 保存 chatId、threadId、workspaceDir、updatedAt | 扩展为控制面计算的严格身份及仓库范围 |
| 同文件 `loadSessions`、`writeJsonAtomic` | sessions.json 主文件、备份和临时文件 rename | 可借鉴崩溃写入思路；平台应使用事务及不可变缓存对象 |
| 同文件 `runCodexExec` | 收到 thread.started 就保存 threadId | 保存绑定早，但不代表工作区或执行检查点安全 |
| 同文件 `buildCodexArgs` | 有 threadId 则 `exec resume`，否则新建 | 仅在严格命中且 runtime 版本兼容时允许恢复 |
| 同文件 `isStaleThreadResumeError` | 匹配错误文本，清除 thread 后新建并重试一次 | 不能直接复制为 DeepAuto 外部副作用任务的自动重跑 |
| 同文件 `setWorkspace`、`resetSession` | 换目录或重置清空 threadId | 不代表停止原进程、撤销凭据或清理所有状态 |

bridge 通过本机共享 Codex 数据和文件系统完成续接，没有实现多 Runner 缓存传输、策略 hash、仓库快照、成员撤销或跨用户恢复判定。

## 3. 先定义三种不同的“继续”

| 类型 | 实现责任 | 本任务范围 |
| --- | --- | --- |
| 继续讨论方案 | 任务 03 的结构化上下文与方案版本 | 不依赖 session，可先完成 |
| 在已知代码基准上开始新的后续任务 | 新 Job/Attempt、重新授权、短期凭据 | 可以安全引用前轮业务结果，不必 resume |
| 恢复 Codex runtime session | 控制面缓存映射和受控 Runner 恢复 | 本任务在严格条件下评估启用 |

第一版只评估“已证明结束且工作区干净”的前轮 session，服务后续明确授权的新任务。崩溃、超时、取消未确认、未知 push/PR 结果或未提交修改的现场不自动续跑。

减少冷启动先度量：重复读取代码耗时、模型开销、任务连续比例和缓存大小。若收益不足，保持 ephemeral，使用任务 03 的受控摘要即可。

## 4. 缓存身份和数据模型

建议 `RuntimeSession` 保存：

- 随机 public handle 和服务端 session key；runtime 原生 threadId 不对用户或模型作为控制参数公开。
- workspace、app/tenant、actor、conversation、repository、逻辑分支、固定 commit、上一受信任执行及新的恢复目标。
- capability ID/policy hash、工具 profile、模型/代理路由版本、Codex 版本、sandbox 配置和 schema 版本。
- 不可变缓存对象引用、manifest hash、内容分类、上次已确认状态、过期策略版本、resume claim owner/generation。

session key 由服务端规范化以上关键范围后计算；客户端不能提供任意 threadId、存储 key、工作区目录或 cache fallback key。

建议状态：`CREATING -> AVAILABLE -> CLAIMED -> AVAILABLE/INVALIDATED`；来源执行未确定时为 `QUARANTINED`，不能命中。失去 claim 不允许旧 Runner 再保存缓存或提交结果，需 generation/fencing 条件。

缓存可用性和 Job 终态分开：任务成功但没有可证明安全的缓存时，正常交付结果，仅 session 不可复用。缓存失败不能将成功任务自动改成待重跑。

## 5. 缓存内容是首要启用门槛

### 5.1 不复制整个 CODEX_HOME

不能缓存用户 auth、config、代理 token、日志、shell history、环境快照、凭据辅助文件、私有资源正文或任意临时文件。工作流中的 bootstrap/session JSON 含执行会话材料，与 Codex runtime transcript 不是同一类数据；不能因为文件叫 session 就打包。

Codex rollout/session 可能含 prompt、工具参数、输出和模型消息，不能假设 threadId 对应的文件天然安全。固定 CLI 版本后必须明确其恢复所需格式和最小文件集，采用受控解析与内容分类。

只有能证明恢复材料不含凭据、用户私有数据、飞书资源结果及其派生内容时才允许保存。正则脱敏或加密不能替代“不得持久化”的要求；若 CLI 必须依赖禁止内容才能 resume，本阶段停止持久化方案，保持 ephemeral。

### 5.2 与飞书资源及附件隔离

任务 03 的 `resource-bound` 轮次、含 Docx/Wiki/Base 当前回复内容的链路永不进入 runtime 缓存。不能把其派生摘要混入后续代码任务来洗掉来源限制。

任务 05 的附件及分析结果受独立政策约束，第一版全部排除 session 缓存，不把用户上传文件随 workspace 打包。恢复只使用允许的代码快照和明确任务约束。

### 5.3 存储与可执行内容

缓存由控制面生成对象引用、加密并校验完整性；恢复过程校验 manifest、大小、数量、格式和内容 hash。解包拒绝绝对路径、`..`、symlink/hardlink 越界和高解压比。

不使用跨分支宽泛 restore key，不允许其他仓库或 fork 写入缓存。不要直接采用可被目标仓库控制的普通 Actions cache 来保存敏感 runtime。对象存储长期凭据只在控制面，Runner 通过绑定当前 attempt 的短期专用通道传输。

## 6. 恢复与保存流程

```text
新任务明确授权 -> 重验成员、仓库、能力与预算
  -> 已持有 conversation claim -> 服务端寻找精确兼容 session
  -> 原子领取 session generation -> 校验来源执行终态与内容分类
  -> 固定 commit 的全新隔离工作区 -> 验证分支/commit/干净状态
  -> 新 OIDC 凭据和独立模型配置 -> 校验缓存后启动 resume
  -> 运行仍绑定新 attempt，新 deadline，不继承旧凭据或 callback
  -> 终态/副作用先持久化 -> 新安全检查点 -> CAS 发布缓存
```

### 6.1 工作区和代码基准

不恢复未知未提交差异。后续任务需要前轮代码时，服务端明确绑定前轮已验证 commit 与授权分支，不盲目使用仓库默认分支，也不自动 checkout 用户传入 ref。

若当前新执行策略总是从默认分支创建全新分支，而旧 session 对应另一个代码基准，则缓存不命中。未来要支持向已有 PR 追加提交，必须另做 PR 所有权和分支写策略，不借 session 功能暗中开放。

workspace 路径变化只有在固定 CLI 已有受支持、可验证的迁移方式时才能恢复；不手工改 rollout 内绝对路径。无法兼容时回到新 session，不冒充恢复成功。

### 6.2 凭据与运行控制

每轮重新领取最小权限短期凭据。旧执行的 OIDC、代理 token、callback claim 不缓存、不恢复、不复用。模型配置固定于新任务快照，用户文本不能选择历史账号、代理或网络权限。

保留硬 deadline、取消、会话锁与远端终态对账。取消请求后不再发布 AVAILABLE；只有旧进程已停止且副作用状态明确，才决定该检查点是否仍可用。运行中撤销成员/仓库权限按现有控制机制请求停止并令缓存失效。

### 6.3 安全降级与未知状态

仅在尚未开始新执行、未发生工具副作用时，缓存缺失/过期/版本不兼容可以选择新建 ephemeral session。向用户说明未恢复，保留无敏感错误类别。

Codex 已开始执行后出现 resume 错误，不能仅凭错误字符串再次执行原需求。先确定进程终止、是否发生文件写入/push/PR 及当前 attempt 状态；无法证明安全时转未知/隔离，不重跑。

检查点保存失败只关闭后续缓存使用，不重新运行任务。持有旧 generation 的迟到上传被拒绝，避免取消后旧进程覆盖新缓存。

## 7. 计划涉及文件

| 文件 | 职责 |
| --- | --- |
| `packages/contracts/src/runtime-session.ts`（新增）、`index.ts` | 精确 session scope、manifest、兼容性和状态契约 |
| `packages/contracts/src/capability-registry.ts` | 新增明确支持恢复的版本化策略，保留现有 v1 不持久化策略，不把 false 改成全局 true |
| `packages/db/prisma/schema.prisma`、新增迁移 | RuntimeSession、版本化 claim、隔离状态与缓存引用 |
| `packages/db/src/runtime-session.ts`（新增）、`index.ts` | 服务端身份映射、精确命中、CAS claim/保存/失效 |
| `apps/worker/src/execute-job.ts`、`worker-bootstrap.ts` | 获得会话执行权后解析恢复资格，不能改变任务准入 |
| `packages/runner-manager/src/codex-session-adapter.ts`（新增）、`index.ts` | 固定 CLI 版本、最小内容解析、resume 和安全结果处理 |
| `apps/gateway/src/app.ts`、执行凭据模块 | 缓存短期传输和 bootstrap 上下文，绑定当前 attempt 的专用 scope |
| `.github/workflows/deepauto-execute.yml` 或独立版本化 workflow | 新隔离目录、受控恢复/保存，不打包整个 HOME/CODEX_HOME |
| `.github/scripts/runtime-session.mjs`（建议新增） | manifest 校验、解包防护、清洁快照、敏感材料排除 |
| `scripts/check-capability-registry.ts`、workflow 边界检查 | 按能力版本校验 ephemeral/resume，保留旧执行与只读策略门禁 |
| `apps/worker/src/execution-control.ts`、对账模块 | 仅在需要时增加缓存失效联动，保留原取消与终态语义 |
| 任务 06 的管理安全投影 | 只显示缓存可用/未命中类别，不显示 threadId、内容或存储链接 |
| 对应契约、DB、适配器、OIDC、workflow 和竞态测试 | 身份、兼容性、污染、取消和副作用失败覆盖 |

能力策略迁移需要明确新任务如何选择版本，不能直接改旧 policy hash 使在途任务突然获得持久化权限。新策略未审查前不注册为默认能力。

## 8. 实施阶段与未来验收

1. 先度量收益并做固定 CLI 的最小格式研究，不保存真实用户 session。
2. 完成身份/兼容性/内容分类契约，使用不含用户数据和凭据的模拟检查点验证拒绝策略。
3. 做受控隔离环境的精确命中与新凭据装配，保持代码写入恢复关闭。
4. 在前轮干净且已确认终态的低风险代码任务中小范围启用，最后才评估更多场景。

未来验收包括：同范围精确命中；跨用户/群话题/租户/仓库拒绝；权限收缩、policy/模型/CLI/commit 变化失效；恶意缓存和越界解包；token/私有正文/附件不入缓存；取消后迟到上传拒绝；并发 claim；缓存丢失安全降级；已发生副作用时 resume 错误不自动重跑；旧 ephemeral 能力保持原行为。

关闭功能后，新任务使用既有 ephemeral 能力；已在执行的恢复任务按绑定策略正常结束或受控取消，不强杀后重跑。缓存先标不可用/隔离，存储删除遵守批准策略和 legal hold，不删除 UNKNOWN 或调查证据。

## 9. 前置决策、完成标准与边界

必须确定缓存价值、固定 CLI 版本、允许内容最小集、存储地域/期限、兼容性、分支基准和取消失效方式。最大存储/运行预算和自动清理必须遵循 [数据治理](../18-feishu-data-governance-retention-design.md)，无批准策略不启用缓存写入或 purge。

完成标准是：安全材料可证明、精确恢复有收益、任何不兼容或身份不明均拒绝、凭据每轮重领、未知副作用不重跑。若内容不可安全分离，交付“保持临时执行并采用任务 03 上下文”的明确结论，而不是以放宽边界完成指标。

本任务涉及策略注册、身份、凭据、callback、队列及执行状态。未来准备 PR 时需要 review plan、code-reviewer 和 execution-safety-reviewer；当前测试与验证暂停，均未执行。它不开放默认分支写入、自动合并、部署、宿主配置复用或 UNKNOWN 自动恢复。
