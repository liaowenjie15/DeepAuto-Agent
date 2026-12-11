# 任务 02：排队提示、阶段进度、长等待提示和结束通知

> 优先级：P0。状态：本地实现及测试用例已编写，运行验收未执行；设计与实施日期：2026-12-09。
> 第 1–8 节保留设计范围；本次实现与配置见第 9 节。迁移尚未应用，功能默认关闭，没有重建或更新运行中的服务。
> 任务导航见 [任务 01](01-feishu-task-control.md)；实施前重新读取当前源码及最近适用规则。

## 1. DeepAuto 已有能力与实际缺口

- [lark-chat-runtime.ts](../../apps/worker/src/lark-chat-runtime.ts) 有 ACK、最终回复、`WAITING_PR` 收尾与 stale claim 的 UNKNOWN 处理。
- [contracts/index.ts](../../packages/contracts/src/index.ts) 已定义 `started`、`progress`、`artifact`、`completed`、`failed` 执行事件；[schema.prisma](../../packages/db/prisma/schema.prisma) 已有 `ExecutionEvent`。
- [deepauto-execute.yml](../../.github/workflows/deepauto-execute.yml) 记录少量工作流事件，Codex `--json` 输出被重定向到 `/dev/null`，事件随最终 callback 提交；不是在线阶段事件通道。
- [execution-service.ts](../../packages/db/src/execution-service.ts) 校验 callback 的完整事件序列并在收尾时保存；现有协议不能直接用作任意中间事件写入口。
- Worker 的租约续期、GitHub 状态对账不等于给飞书用户推送进度。

缺少排队/阶段/长等待的持久化反馈、用户偏好和可靠投递。不能仅新增一个定时器就宣称完成端到端进度。

## 2. bridge 如何实现

| bridge 源码 | 实现方式 | DeepAuto 应如何吸收 |
| --- | --- | --- |
| [src/codex.ts](../../../feishu-codex-bridge/src/codex.ts) `emitProgressLine`、`extractCodexProgress` | 增量解析 stdout JSONL，将 thread、turn、工具及消息事件转为短摘要 | 第一版只采用可信的阶段码；工具级摘要后置 |
| [src/server.ts](../../../feishu-codex-bridge/src/server.ts) `recordTaskProgress` | 保存有限进度记录和最近摘要 | 有界记录，但不要保存原始工具参数 |
| 同文件 `startDynamicHeartbeat`、`formatTaskHeartbeat` | 动态间隔、耗时、队列、最近进展 | 区分仍运行与确有新进展 |
| 同文件 `processDirectChatWork` | 最终结果为主，长等待只提示一次 | 普通问答低打扰，长任务阶段反馈 |
| 同文件 `notifyStartupRecoveries` | 服务启动后通知中断任务 | DeepAuto 应先查真实执行状态，不能重启即判远端中断 |

bridge 的 `/heartbeat`、`/mode` 修改全局配置；`updateNextSteps` 的后续步骤来自固定规则。其敏感文本正则不是可靠的日志脱敏边界，不能直接转发原始命令和错误。

## 3. 目标体验与范围

第一版发送内容限定为：已排队、已开始、正在执行、正在检查、准备交付、已完成、失败、取消处理中、已取消、结果未知。阶段只能由已验证的运行事实触发。

普通问答默认 ACK 加最终回复；等待超过工作区阈值时最多提示一次。代码任务在状态改变时通知，并在较长无变化时发送限频等待提示。发送间隔、每任务通知上限和每工作区速率由服务端配置，不接受无限高频值。

“仍在运行”不代表产生新进展；“取消处理中”不代表已取消；没有接收到阶段时显示未知或等待状态，不猜测工具和完成比例。

## 4. 分层实现方案

### 4.1 先建立统一安全状态投影

从 Job、Attempt、Execution、取消意图及已接收阶段生成 `TaskProgressView`。只包含公开任务号、阶段枚举、可信时间、数据新鲜度及安全结果链接；与任务 01 共用目标授权。

队列提示只保证“当前有等待任务”；精确位置若展示，必须说明是快照，并按当前可见范围计算，不能泄露其他用户任务量或全局队列细节。

### 4.2 在线阶段事件独立于终态 callback

建议新增版本化阶段请求：`schemaVersion`、`attemptId`、`sequence`、`phase`，其中目标 execution 从路由与受信任凭据绑定读取。客户端时间只能辅助诊断，状态时间以服务端接收为准。

Gateway 验证已绑定 GitHub run 的短期 OIDC/执行凭据、仓库、workflow、attempt、有效期和当前状态。不要把 Codex 模型代理 token 顺带赋予事件写权限；若复用认证辅助模块，仍使用独立 audience/scope。

请求拒绝自由文本日志、任意 URL、命令参数和正文。阶段码单调递进或按显式允许图转换；重复 sequence 同内容幂等，不同内容冲突拒绝；终态后的进度忽略并保留最小诊断，不得覆盖终态。

新增独立 `ExecutionProgress` 或单独序列空间，避免与现有 `ExecutionEvent.sequence` 冲突。最终 callback 的 started/terminal 验证继续生效；在线阶段不被拼成重复终态序列。

### 4.3 工作流采集

第一版仅由受控 workflow 在启动 Codex、进入检查、开始交付等固定位置发送阶段码。阶段通道失败不重跑 Codex、不重新 push 或创建 PR；终态 callback 仍为任务结果依据。

工具级阶段若后续确有价值，再增加固定版本 Codex JSON 适配器，过滤到已批准工具类别；不保留原始 JSON、shell 参数、输出或 reasoning 内容，不按任意 item 字段透传。

### 4.4 出站通知的独立持久化

建议新增 `LarkNotification`，按原任务及来源消息绑定目标，包含 kind、阶段版本/时间窗口、唯一 delivery key、claim、状态与发送时间。无需正文的阶段通知由枚举渲染，不保存用户正文。

Worker 在发送前重新验证成员、当前 workspace、app/tenant 和消息归属。使用原消息锚点和稳定 provider UUID；内部成功以飞书确认的 message ID 为准。

发送超时为 UNKNOWN，不自动再次发送同一通知；未来窗口的等待提示不是重发未知通知，但必须受未知状态熔断和通知上限约束。最终回复继续沿用现有 `finalReply` 幂等，不能被阶段投递消费。

### 4.5 重启、终态和偏好

调度器读取数据库阶段与 `lastNotified`，不能依靠进程内 timer 记忆。重启后先对账远端状态；若远端仍活跃，仅恢复等待通知，不能说“任务已中断”。终态一旦确认，停止后续心跳并发送一次最终通知。

展示偏好建议按 workspace/actor/conversation 绑定；群聊采用受控群默认，不允许某个普通成员通过 `/mode` 修改全局。调整通知频率不能改变执行截止时间、审计或授权。

## 5. 计划涉及文件

| 文件 | 职责 |
| --- | --- |
| `packages/contracts/src/execution-progress.ts`（新增）、`src/index.ts` | 阶段码、版本、序列与安全投影契约 |
| `packages/db/prisma/schema.prisma`、新增迁移 | 在线阶段、通知幂等/claim、必要的偏好记录 |
| `packages/db/src/execution-progress.ts`、`lark-notification.ts`（新增）及 `index.ts` | 单调状态更新、通知领取与收尾 |
| `apps/gateway/src/app.ts` | 独立进度入口，绑定已授权 execution |
| `packages/github/src/actions-oidc.ts` 及相关执行凭据模块 | 仅在缺少阶段 audience/scope 时最小扩展，不能扩大模型代理权限 |
| `.github/workflows/deepauto-execute.yml` | 在可信阶段发送受限事件 |
| `.github/scripts/execution-progress.mjs`（建议新增） | 请求封装、大小限制、无敏感日志、有限重试纯阶段提交 |
| `apps/worker/src/lark-progress-runtime.ts`（新增）、`worker-bootstrap.ts` | 独立通知调度，不阻塞最终回复 |
| `apps/worker/src/lark-chat-runtime.ts` | ACK/最终通知复用与长等待协调 |
| `packages/lark/src/client.ts` | 复用安全文本 reply；卡片更新后置 |
| 对应契约、DB、Gateway、Worker、workflow 测试 | 阶段乱序、投递未知、重启和终态竞态 |

若增加卡片更新，需要新建更新 claim 和版本比较，不能直接修改已发送消息而无持久化。第一版可全部采用文本。

## 6. 安全边界与失败处理

1. 工作流只提交阶段事实，不能凭阶段请求变更 actor、仓库、执行目标或终态。
2. 不把日志、原始 webhook、飞书资源正文、令牌、工具参数和隐藏推理用于进度文案。
3. 通知失败不改变执行结果，不触发新的 attempt，不重放外部写入。
4. 保留硬截止时间和取消链路；不复制 bridge 的 `killOnTimeout: false` 无限等待方式。
5. 每次发送重验成员及租户；撤销授权后停止新通知，不向群内披露私人任务。
6. 进度通道过载时丢弃可合并阶段，优先保留控制与最终回复；不能因心跳洪峰阻塞取消。

## 7. 实施步骤和未来验收

1. 先完成数据库状态投影、排队和一次长等待提示，不改 workflow。
2. 再接在线阶段认证、持久化和固定阶段采集。
3. 增加重启恢复、偏好和通知限流；工具级摘要单独评估。

验收覆盖：普通问答低打扰、队列积压、同阶段重复与乱序、过期/跨 execution 凭据、终态后阶段、取消竞争、重启、发送超时、成员撤销、非法内容字段、最终回复唯一性。阶段发送网络失败时必须证明代码执行和 PR 没有被重跑。

关闭开关后停止新阶段发送与通知生成，保留已接收状态和未决投递，最终 callback 继续正常工作。不得通过清空通知表恢复服务。

## 8. 依赖与决策

与任务 01 共用公开任务号、范围查询与独立调度；与任务 06 共用安全指标。需要确定通知频率、上限及群聊默认，建议先用保守服务端默认并支持关闭。

本任务不提供 UNKNOWN 重发或自动修复，遵守 [恢复设计](../17-feishu-unknown-recovery-design.md) 与 [数据治理](../18-feishu-data-governance-retention-design.md)。未来 PR 涉及 Gateway、OIDC、DB、workflow 和执行状态，需要 review plan、code-reviewer、execution-safety-reviewer；当前验证暂停，均未执行。

## 9. 2026-12-09 本地实施记录（尚未运行验收）

### 9.1 在线阶段与可信边界

新增严格版本契约 `execution-progress.ts`，只接受版本 1、当前 attempt、公认的阶段与固定序列：`EXECUTING/1`、`CHECKING/2`、`DELIVERING/3`。拒绝额外字段、自由文本、URL、日志和任意终态。序列允许跳过丢失阶段但只能向前，同序列同内容幂等，阶段存于独立 `ExecutionProgress`，不占用最终 `ExecutionEvent.sequence`。

Gateway 新增 `/github/actions/executions/:executionId/progress`，采用独立 OIDC audience `deepauto-execution-progress-v1`；继续校验配置的仓库、workflow、ref、事件和 GitHub 签名，由数据库重验已绑定 run ID/run attempt、attempt、当前 Job 代际、未过期 callback claim 与当前仓库 allowlist。路由 execution ID 只用于定位，不能凭它取得访问权限。请求体流式限制为 1024 字节。原模型代理 token 与 callback audience 无阶段写权限，原终态 callback 校验未修改。

工作流仅在启动 Codex、进入项目检查与进入交付时提交固定阶段。上报脚本在 Codex 启动前复制到已有受控状态目录，后续执行该副本，并从上报进程移除 GitHub 写令牌；不执行模型修改过的工作区上报脚本。阶段上报使用独立 OIDC token、5 秒请求超时，不记录响应正文、凭据或错误，不自动重试，也不改变 Codex、push、PR 或最终 callback 流程。

### 9.2 共享投影、通知与最终回复

任务 01 查询和通知服务共用 `TaskProgressView`，从当前 Job、attempt、Execution、已接收阶段及取消意图派生公开号、阶段、可信记录时间与新鲜度。代码执行的运行断言需要近期受控远端状态查询确认；重启后先对账绑定 GitHub run，不能因进程重启就宣布中断。远端状态无法确认时抑制新的运行通知，用户仍可查询历史记录和新鲜度。终态继续以现有 callback/对账状态机为准。

新增 `LarkNotification` 保存原任务消息、枚举 kind、阶段或等待窗口版本、唯一键、claim 与 provider message ID，不保存通知正文或用户指令。使用原消息锚点回复；稳定 delivery key 经现有客户端生成 provider UUID。领取前重新读取当前投影、当前 attempt、成员 active、sender open ID、workspace/app/tenant 和群 allowlist，过时阶段或已终结任务的通知标为 `SKIPPED`。

飞书确认 message ID 才标为 `SENT`；发送失败或过期 claim 转为 `UNKNOWN`，不自动重投，且熔断该任务后续阶段通知。最终回复继续使用原 `finalReply` 幂等，不被通知 claim 消费，也不受阶段通知总量或熔断影响。聊天模型执行与 ACK/最终回复轮询拆成独立 active Promise，长模型请求不阻塞已完成代码任务的最终回执。通知、取消控制和最终回复分别调度。

普通问答默认 ACK 与最终回复，排队或处理中超过长等待阈值时最多一次提示。代码任务报告可信排队/阶段变化；长时间无新阶段时按窗口发送等待提示，文案不推断工具、完成比例或新增进展。结束、失败、已取消与结果未知继续沿用原最终回复，不另发重复的“结束通知”。

### 9.3 偏好、限流和关闭行为

新增私聊命令 `/notifications normal`、`/notifications quiet`，中文严格别名为 `任务通知 normal/quiet`。偏好持久化绑定 workspace、当前成员和 conversation；只影响当前私聊的阶段/等待通知，不影响 ACK、最终回复、执行期限或取消。群聊拒绝该偏好修改，使用服务端工作区默认策略。

| 服务端配置 | 默认值 | 允许范围 |
| --- | --- | --- |
| `LARK_PROGRESS_MINIMUM_INTERVAL_MS` | 60000 | 60000–3600000 |
| `LARK_PROGRESS_CHAT_WAIT_MS` | 120000 | 60000–3600000 |
| `LARK_PROGRESS_WAITING_INTERVAL_MS` | 600000 | 300000–3600000 |
| `LARK_PROGRESS_MAXIMUM_NOTIFICATIONS` | 20 | 1–20 |
| `LARK_PROGRESS_WORKSPACE_PER_MINUTE` | 30 | 1–30 |

生成与领取使用工作区事务锁分别核算预算；每个任务同一时刻最多一项未决通知。扫描使用持久化 `progressScannedAt` 轮转，避免最早一批任务永久占据候选集合，不依据创建时间排除长期排队任务。所有通知量均受服务端上限约束。

三个开关默认关闭：Gateway `DEEPAUTO_EXECUTION_PROGRESS_ENABLED=false`，Worker `LARK_PROGRESS_ENABLED=false`，GitHub 仓库变量 `DEEPAUTO_EXECUTION_PROGRESS_ENABLED` 未设置或不为 `true` 时工作流不发送阶段。关闭只停止新阶段提交/接收与新通知生成；Worker 仍保留并处理已落库投递和过期 claim，已有状态和最终 callback 不清空。私聊偏好命令还受任务 01 的命令准入开关约束。

### 9.4 迁移与验收状态

新增迁移 `20261209020000_execution_progress`，依赖任务 01 迁移，扩展在线阶段、通知、偏好、扫描位置和远端观测时间，不删除已有幂等记录或审计事实。数据库尚未应用迁移，Prisma 客户端尚未重新生成。

已编写契约、命令、Gateway、Worker、脚本及数据库集成用例，覆盖严格字段、独立 audience、非法频率、阶段幂等/乱序/终态、run/attempt/仓库绑定、过时通知、投递未知、最终回复独立、私聊一次等待和偏好。所有用例均未运行。真实 OIDC、跨 execution/过期凭据、终态与通知并发、重启对账、飞书超时、群权限撤销、工作流上报失败不重跑代码或 PR 等仍须在受控沙箱验收。

本轮只进行了源码阅读、实现、代码格式整理和只读静态审阅。测试、构建、lint、typecheck、Prisma 生成、数据库迁移、校验脚本、真实服务验证均未执行。代码格式整理曾发现一处新文件括号错误，已修复，不能将格式整理视为功能验证通过。未提交、推送或准备 PR；恢复验证后准备 PR 仍须执行 `bun run review:plan -- <base-ref>` 并满足仓库交付门槛。

`code-reviewer` 与 `execution-safety-reviewer` 最终静态复核均未发现新的已确认 blocking 问题。审阅期间发现的可信脚本来源、过时通知、工作区配额、请求体大小及 Prisma 锁查询返回类型问题已修复；静态复核不构成运行验收。
