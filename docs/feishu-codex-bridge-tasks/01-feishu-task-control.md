# 任务 01：飞书任务状态、取消、列表与详情

> 优先级：P0。状态：本地功能代码、迁移与测试用例已编写，运行验收未执行；设计与实施日期均为 2026-12-09。
> 第 1–9 节保留设计时的范围与门槛；本次实际实现、产品决策、配置及未完成的验收见第 10 节。数据库迁移尚未应用，功能尚未部署。

## 1. 七项任务及依赖

| 编号 | 独立方案 | 优先级 | 主要依赖 |
| --- | --- | --- | --- |
| 01 | 本文：任务控制 | P0 | 复用现有授权、消息持久化、取消 Worker |
| 02 | [排队提示与阶段反馈](02-feishu-progress-feedback.md) | P0 | 与 01 共用任务查询、出站投递基础 |
| 03 | [多轮讨论与方案确认](03-conversation-context-and-confirmation.md) | P1 | 01 的独立控制入口；不依赖 runtime 缓存 |
| 04 | [仓库只读分析](04-repository-readonly-analysis.md) | P1 | 可独立实施；复用 01、02 的控制与反馈 |
| 05 | [附件与产物交付](05-attachments-and-artifact-delivery.md) | P1 | 出站投递；跨 Runner 使用时需要受控存储 |
| 06 | [管理、就绪诊断与故障统计](06-operations-and-readiness.md) | P2 | 先聚合已实现状态；Web 身份认证单独建设 |
| 07 | [Codex session 缓存与恢复](07-codex-session-resume.md) | P2 | 晚于取消、上下文分类、隔离与缓存治理 |

建议逐项交付，不把 07 作为前六项的前置条件。每项可以分小 PR；本轮没有准备 PR 或提交、推送。

## 2. DeepAuto 当前事实与缺口

- [lark-ingress.ts](../../apps/gateway/src/lark-ingress.ts) 已完成规范化、允许群检查、成员授权，再调用 `createOrGetLarkMessage` 持久化；Gateway 不直接执行模型任务。
- [lark-message.ts](../../packages/db/src/lark-message.ts) 的 `claimNextLarkMessage` 阻止同 conversation 的后续普通消息越过较早的 `QUEUED`、`CLAIMED`、`WAITING_PR` 记录。
- [execution-user-control.ts](../../packages/db/src/execution-user-control.ts) 已有 `controlConversationExecution`，支持 self/workspace 范围内的活动任务状态和取消意图。
- [app.ts](../../apps/gateway/src/app.ts) 在 GitHub 评论流程调用 `parseGitHubExecutionControlCommand`；飞书聊天工具没有对应控制入口。
- [lark-chat-runtime.ts](../../apps/worker/src/lark-chat-runtime.ts) 主要处理 ACK、聊天与 PR 最终回执，没有确定性的任务列表、历史详情命令。

因此缺口是飞书控制入口、稳定的任务选择方式及安全的详情投影，不是重新实现任务队列或远程取消。尤其不能把“取消”作为普通模型消息排在 `WAITING_PR` 后面。

## 3. bridge 的对应实现

源码位置均位于 `/Users/liaowenjie/Desktop/feishu-codex-bridge`：

| 位置 | 行为 | 可借鉴点及限制 |
| --- | --- | --- |
| [src/server.ts](../../../feishu-codex-bridge/src/server.ts) `handleCommand` | 处理 `/status`、`/list`、`/task`、`/td`，在普通聊天入队前执行 | 状态命令无需模型，也不等待长任务 |
| 同文件 `formatTaskHeartbeat`、`formatTaskDetail` | 展示耗时、最近进展、队列和建议 | 提供可理解的信息，不只返回 running |
| 同文件 `getAllOpenTaskList` | 枚举所有聊天的未完成任务 | 不可复制其跨聊天展示范围 |
| 同文件 `getTaskDetail`、`getTaskDetailBySelector` | 接受任务 ID 或当前列表序号 | 直接 ID 查询缺少 DeepAuto 所需的范围重验 |

当前 bridge 命令表没有完整的用户取消执行链路，不能将 DeepAuto 的取消建设描述为直接移植已有功能。DeepAuto 应复用自己的取消状态机。

## 4. 目标和第一版范围

第一版提供 `/status`、`/cancel`、`/tasks`、`/task <公开任务号>`，以及严格等价的中文命令。自然语言模糊识别放在后续；模型不得决定取消哪个任务。

默认只查询、取消当前成员在当前 conversation 的任务。管理员扩展命令仅 OPERATOR/ADMIN 可用，仍限定当前 workspace 和 conversation，不默认枚举整个工作区或所有群。

任务详情只返回公开任务号、任务类型、可信状态、耗时、经过筛选的阶段、取消状态及授权结果链接。第一版不展示其他成员的原始指令、内部 ID、原始执行错误或日志正文。

## 5. 实现流程

```text
飞书事件 -> 租约和租户检查 -> 成员授权 -> 入站唯一持久化
  -> 确定性分类：控制命令 / 普通消息
  -> 控制命令独立 claim，不受普通聊天 WAITING_PR 阻塞
  -> Worker 再查当前成员与任务归属 -> 控制服务/只读投影
  -> 持久化命令结果及独立投递记录 -> 回复原消息
```

### 5.1 入站与独立调度

新增纯解析模块；分类结果写入消息类型字段，例如 `CHAT` / `TASK_CONTROL`。不可让请求端传入 actorId、workspaceId 或 message kind 来绕过分类。

独立控制轮询/Worker 使用单独 claim，避免被 `startLarkChatRuntime` 中等待模型调用的单一 `active` Promise 阻塞；普通聊天领取必须显式排除控制消息。不要删除原有普通消息顺序条件。

控制消息仍具备来源事件唯一性、claim 和完成状态。先落库再受理，不能在 SDK 回调中直接调用 GitHub cancel。

### 5.2 任务选择与权限

为任务生成随机、不透明的公开号。收到公开号后，按 workspace、actor、conversation、任务类型和角色重新查询；公开号不是授权凭据。序号若后续支持，必须绑定一次列表快照，避免并发排序变化导致误取消。

无任务号的 `/cancel`：先查当前成员当前会话正在运行的任务；没有运行项时才考虑唯一排队项。目标不唯一就展示安全候选并要求指定，不能直接取消最早一项。若支持群话题内跨成员控制，必须走显式管理员范围。

### 5.3 取消语义及竞态

复用 `requestJobCancellation`、取消 Outbox 和 `execution-control.ts`。明确区分已取消、取消已请求、取消处理中、无法取消、结果未知；GitHub 接受取消请求不等于进程已经停止。

需要指定目标时，将现有 `controlConversationExecution` 的选择与执行拆为可复用的受限服务，不能把公开号解析后直接调用低层取消函数。目标和当前 attempt 由服务端绑定；并发完成、重试产生新 attempt 时，不得误取消后续执行。

命令投递失败不重跑取消操作。取消请求及审计在回复前持久化，重复事件只读取同一命令结果。原子性不足时引入独立 `TaskControlRequest` 记录保存目标、结果和幂等事实。

## 6. 涉及文件

| 文件 | 计划改动 |
| --- | --- |
| `apps/gateway/src/lark-task-control-command.ts`（新增） | 确定性命令解析，不执行副作用 |
| `apps/gateway/src/lark-ingress.ts` | 授权后分类、持久化，保留原租约与准入顺序 |
| `packages/db/prisma/schema.prisma`、新增迁移 | 消息种类、公开任务号；必要的控制请求持久化和唯一约束 |
| `packages/db/src/lark-message.ts` | 普通领取排除控制消息；新增控制 claim 或拆到独立模块 |
| `packages/db/src/execution-user-control.ts` | 提取授权目标选择、状态投影、明确目标取消 |
| `packages/db/src/lark-task-control.ts`（新增）、`src/index.ts` | 控制幂等、列表和详情查询、导出 |
| `apps/worker/src/lark-task-control-runtime.ts`（新增） | 独立调度、权限重验、命令收尾 |
| `apps/worker/src/lark-chat-runtime.ts`、`worker-bootstrap.ts` | 复用安全回执基础，装配控制 runtime |
| `packages/lark/src/client.ts` | 原则上复用 `reply`；仅在抽取通用投递能力时调整 |
| 对应 `*.test.ts`、DB 集成测试 | 调度隔离、权限、竞态、幂等与取消终态覆盖 |

`job-lifecycle.ts`、`execution-control.ts` 及现有控制队列优先复用；只有明确的接口缺口才改动，不能顺带重写其重试逻辑。

## 7. 安全边界

1. 当前成员必须 active；执行前再次核对 sender open ID、租户和 workspace。群聊仍要求允许群和显式 @。
2. self 不能读取或取消其他成员任务；workspace 范围不能越过当前 conversation。身份不能来自模型或自由文本。
3. 不在飞书回复中输出内部 job/attempt/execution ID、令牌、原始错误、原始 webhook 或其他成员正文。
4. `UNKNOWN` 不转换为“重试原任务”；本功能不提供恢复、重发、合并、部署或任意工作流控制。
5. 为查询和取消分别限流，保证控制通道容量，防止大量状态查询饿死终态通知或取消调度。

## 8. 分阶段交付与未来验收

1. 先实现安全状态查询、公开号和独立 claim；证明长任务期间仍能及时回复。
2. 再接入取消，复用现有 Outbox；覆盖重复命令、已完成任务和取消/完成竞态。
3. 最后增加列表和历史详情，限制分页、字段及访问范围。

未来必须覆盖：未授权/已撤销成员、跨租户/跨会话公开号、同群不同用户、重复事件、并发 Worker、`WAITING_PR` 阻塞、取消请求成功但远端未停、命令回复未知、重启后的取消幂等。真实环境仅使用受控沙箱。

开启后若控制 claim 或投递异常，可关闭新增命令准入并继续处理已落库取消意图；不能回滚删除未决控制记录。迁移采用先扩展后收缩，不删除既有幂等和审计事实。

## 9. 依赖、实施前决策与交付门槛

待确定产品命令别名、允许管理员查看的最小字段及公开任务号格式；建议默认 self，管理员范围显式选择。上述未决项不阻塞本文档创建。

后续涉及 Gateway、DB、队列和执行状态，准备 PR 时按仓库要求执行 `bun run review:plan -- <base-ref>` 并遵循 `.codex/review-protocol.md`，需要 code-reviewer 和 execution-safety-reviewer。当前测试与验证暂停，未运行这些步骤。

相关边界：[UNKNOWN 恢复设计](../17-feishu-unknown-recovery-design.md)、[数据治理](../18-feishu-data-governance-retention-design.md)、[沙箱验收矩阵](../19-feishu-sandbox-e2e-acceptance-matrix.md)。本任务不代替这些设计，也不自动开放 UNKNOWN 恢复。

## 10. 2026-12-09 本地实现记录（尚未运行验收）

### 10.1 第一版命令与范围

| 英文命令 | 严格等价中文命令 | 行为 |
| --- | --- | --- |
| `/status` | `任务状态` | 展示本人当前 conversation 的活动任务，最多 5 项 |
| `/cancel [任务号]` | `取消任务 [任务号]` | 指定公开号取消；未指定时优先唯一运行项，否则选择唯一排队项；有歧义则只列出候选 |
| `/tasks [页码]` | `任务列表 [页码]` | 当前 conversation 的活动及历史任务，每页 5 项，页码 1–99 |
| `/task <任务号>` | `任务详情 <任务号>` | 展示当前范围内一项任务的安全投影 |

OPERATOR/ADMIN 可在命令与任务号或页码之间加入 `--conversation`，显式查询或控制当前 conversation 内的其他成员任务，例如 `/task --conversation T_<32位小写十六进制>`。普通成员无此权限。所有查询仍限定当前 workspace、应用、租户、chat 与 conversation；不支持列表序号取消或自由文本指定身份。

公开任务号存于 `LarkMessage.publicTaskId`，格式为 `T_` 加随机 UUID 的 32 位小写十六进制内容；它不编码内部 ID。普通聊天任务关联代码 Job 后继续使用同一公开号。任务类型由是否存在关联 Job 在服务端派生。控制消息不进入任务列表。历史消息迁移为 `CHAT`，不会把旧文本重新识别成取消命令。

### 10.2 已编写的实现

- Gateway 保留既有租约、规范化、允许群、显式 @ 和成员授权顺序；持久化模块只根据授权后的 instruction 解析消息种类，调用方不能传入 kind。纯解析器位于 `packages/db/src/lark-task-control-command.ts`，Gateway 的同名模块复用该实现；参数错误的已知命令返回帮助，不交给模型。
- 新增 `LarkMessageKind` 和一对一 `TaskControlRequest`，保存命令、服务器绑定的范围、选择的目标及 attempt 号、结果与完成时间。普通 claim、ACK 和最终回执处理均显式排除控制消息，保留普通消息 FIFO 条件。
- `lark-task-control-runtime.ts` 使用独立于聊天模型的调度，并为查询和取消各保留一个处理通道。飞书基础配置完整时，即使未配置聊天模型也会启动控制通道；聊天模型配置一旦提供则仍须完整。关闭时先等待控制通道结束，再关闭共享飞书客户端。
- 控制事务锁定命令及当前成员，重验 active、sender open ID、群允许列表和当前角色；查询和取消分别限制为每成员每分钟 20 次与 5 次。安全投影只包含公开号、任务类型、可信状态、耗时、枚举映射的阶段及取消状态；详情中的 PR 链接还须通过当前仓库配置和 allowlist 核对。
- 指定 Job 取消由 `execution-user-control.ts` 的受限服务再次查询目标，绑定所观察的状态和当前 attempt；`job-lifecycle.ts` 提取事务内复用入口，复用原取消 Outbox，不改变远程调度重试逻辑。取消意图、Outbox、审计和加密命令回复在同一事务提交。
- 已排队且未被领取的聊天消息可以本地取消。已进入模型处理但尚无 Job 的任务暂不支持中断；Job 已运行但尚未建立 Execution 的准备窗口也拒绝取消，避免执行启动竞态下误报已经停止。
- 命令提交后复用 `LarkMessage.finalReply` 的独立持久化投递状态。回复失败或超时进入 `UNKNOWN`，不重跑取消、不重新投递未知回复。控制命令直接回复，ACK 标为 `SKIPPED`；成员撤销、角色降级或群从 allowlist 移除后，待投递回复标为 `SKIPPED` 并审计，不阻塞后续投递批次。

### 10.3 配置和迁移

新增 Gateway 开关 `LARK_TASK_CONTROL_ENABLED`，默认 `false`，`.env.example` 同步列出。开关只影响新控制命令准入；关闭后 Worker 仍处理已落库控制消息、取消意图及回执。Gateway 与 Worker 使用一致的 `LARK_ALLOWED_GROUP_CHAT_IDS`。

迁移文件：`packages/db/prisma/migrations/20261209010000_lark_task_control/migration.sql`。采用扩展式迁移，新增种类、公开号、聊天取消时间、控制请求表、投递跳过状态及必要索引，不删除既有幂等或审计事实。尚未应用迁移或生成 Prisma 客户端；恢复验证后须按仓库流程生成客户端、构建、应用到隔离测试库并验收，不能直接宣称现有服务已具备这些功能。

### 10.4 已编写但未执行的用例与剩余门槛

新增解析器单元用例、独立 Worker 用例、Worker 配置用例及 `tests/integration/lark-task-control.test.ts`，覆盖严格别名、非法选择器、普通 FIFO 与独立 claim、并发领取、成员/租户/会话范围、群撤销、重复事件、取消 Outbox 幂等、歧义选择、聊天取消限制、事务回滚、attempt 代际、完成竞态、分页、分别限流、投递未知及权限撤销。

本次只进行了源码阅读、实现、代码格式整理和只读静态代码审阅。测试、构建、lint、typecheck、Prisma 生成、数据库迁移、校验脚本及真实飞书/GitHub 服务验证均未执行。准备 PR 前仍须在验证恢复后执行 `bun run review:plan -- <base-ref>` 并完成仓库交付门槛；本次未提交、推送或准备 PR。

`code-reviewer` 与 `execution-safety-reviewer` 的最终只读复核均未发现已确认的 blocking 问题；最初提出的取消阶段显示与控制启动依赖模型配置两项 non-blocking 建议已处理。静态复核结论不代表运行验收通过。

真实取消请求已被远端接受但尚未停止、真实服务下的重启与取消幂等、回复不确定、跨工作区及真实群话题交互等仍须按第 8 节在受控沙箱验收。新增用例的存在不代表这些项目已经通过。
