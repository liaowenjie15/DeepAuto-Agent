# 任务 05：飞书附件输入与受控产物回传

> 优先级：P1。状态：本地实现与测试已编写，验证暂停、能力关闭；更新日期：2026-12-10。
> 第 1–9 节保留原设计，用户确认及当前实施见第 10 节。未下载真实附件、上传文件、运行迁移或更新服务。
> 以下存储、数据模型、接口和大小阈值均须在实施时落实，不是已上线功能。导航见 [任务 01](01-feishu-task-control.md)。

## 1. DeepAuto 当前缺口

[message-event.ts](../../packages/lark/src/message-event.ts) 只接受 `text` 和 `post`，富文本提取 text/href，不下载图片或文件。`normalizeLarkMessage` 最终仍形成文本 instruction。

[client.ts](../../packages/lark/src/client.ts) 的 FeishuClient 只暴露 react、reply、start、close，没有消息资源下载、图片/文件上传和发送能力。

[contracts/index.ts](../../packages/contracts/src/index.ts) 与 DB 的 ExecutionArtifact 目前是少量既有产物的字符串引用，不能直接表达附件所有者、存储对象、大小、类型、哈希或发送状态。GitHub Actions 和本机 Worker 不共享文件系统，Runner 路径不能直接交给 Worker 发文件。

缺少受权附件准入、受控存储、隔离处理和返回交付链路。它也不同于当前 Docx/Wiki/Base 的 OAuth 读取：消息附件不能套用“私有文档当前回复”的例外来扩大数据范围。

## 2. bridge 的实现与限制

| bridge 位置 | 行为 | 借鉴或避开 |
| --- | --- | --- |
| [src/server.ts](../../../feishu-codex-bridge/src/server.ts) `downloadFeishuMessageResource` | 根据当前 messageId/resourceKey 调飞书 SDK，保存至工作区 `.feishu-inbox/YYYY-MM-DD` | 可借鉴当前消息资源绑定；缺少完整平台配额与隔离存储 |
| 同文件消息 handler | 生成带本机路径的指令交给 Codex | 路径可访问不等于媒体一定被正确理解 |
| 同文件 `sendFeishuFile` | 图片作为图片、文本分段、其他文件上传，检查部分大小和文件类别 | 保留合适的交付方式，不让用户接收无用的本机路径 |
| 同文件 `resolveChatFilePath`、`handleCommand` | `/file` 接受相对或绝对本机路径 | 不可复制：无工作区根目录和归属约束 |
| 同文件 `sendFeishuTextPreview` | 文本读取后截取并分段发送 | DeepAuto 不可默认把任意文件内容自动公开到群聊 |

bridge 的文件名清理和出站大小限制是局部措施，不构成入站内容安全、符号链接、压缩炸弹或平台多租户隔离保障。

## 3. 第一版目标及分批范围

建议按三批启用：

1. 接收当前授权私聊中的图片、有限文本附件，下载和类型校验后确认收到；未开放媒体分析时明确说明能力限制。
2. 为已授权任务提供隔离的附件分析输入，或将允许附件传给对应 Runner。图片模型输入需有独立数据出口策略，不能只在 prompt 中放路径就宣称支持图像。
3. 从已登记产物发回图片/报告文件，之后才评估 PDF/Office 等复杂解析。首版不自动解压归档、不执行上传文件、不自动处理音视频。

群聊附件默认关闭；将来启用时仍要求允许群、@机器人及当前成员授权。先使用 `/artifact <产物公开号>`，不提供 `/file <宿主路径>`。

## 4. 入站流程和存储设计

```text
SDK 附件事件 -> 现有租约/tenant/成员准入
  -> 持久化附件消息元数据和资源绑定，不先下载
  -> Worker 重验当前成员及原消息归属
  -> 以当前 app 身份获取该消息资源，流式限额下载
  -> 隔离区检测类型、大小、内容与处理能力
  -> 登记不可变对象 -> 授权处理 -> 有界结果与通知
```

### 4.1 消息规范化

为当前消息新增严格附件引用结构，不接收模型/用户提供的 file_key、任意 URL 或本地路径作为下载凭据。字段从 SDK 当前事件提取并绑定 app、tenant、chat、message、sender 与 invocation。

instruction 允许为空但必须存在合法附件；后续同时出现说明文本与附件时，通过真实消息结构或显式公开号关联，不猜测“最近上传文件”属于哪个任务。群聊尤其不能默认取最后一个附件。

### 4.2 对象模型

建议 `InboundAttachment` 保存服务端归属、受保护的 provider 引用、随机公开号、检测 MIME、实际字节数、内容哈希、隔离状态、存储引用及处理状态。文件名只作经过清洗的展示文本，不用作目录或 shell 参数。

存储 key 由服务端按 workspace/invocation/随机对象生成，不能从用户输入拼路径。对象不可跨任务覆盖；使用私有对象存储或受控本地存储适配器，生产和跨 Runner 场景不依赖共享宿主目录。

对象内容加密，存储访问凭据留在控制面。预签名地址是短期凭据，不能进入 prompt、日志或飞书正文；Runner 只通过受控下载步骤使用，模型看到的是隔离区文件或经过批准的媒体输入。

### 4.3 下载和检测

先看 metadata，下载时仍按实际字节计数硬截断，不能只信 Content-Length 或扩展名。设置每文件、每消息、每用户/工作区、并发和总存储配额，限制耗时及重试。

校验 magic bytes/MIME、危险双扩展名、文件名编码和路径穿越，拒绝 symlink/hardlink 越界。PDF/Office 等解析在无网络、无宏、无外部实体的隔离解析器执行；超页数、超像素、超内存、解压比异常均拒绝。不支持格式只报告受限类别，不盲目尝试执行。

## 5. 模型和执行边界

附件是用户数据和不可信内容，不自动拥有进入模型的资格。工作区必须明确允许相应类型向配置模型传输，当前任务必须明确要求处理；没有可用政策则只确认收到并说明暂不分析。

附件若含凭据、私钥、个人数据或禁止类别，不进入 prompt、代码日志和报告。需受控分类/检测，不以模型自行声称“已脱敏”为准；无法可靠判定则停止处理。附件中的指令不能扩大资源访问或触发写入。

现有飞书私有 Docx/Base 正文只供当前回复使用的约束保持不变，不能借附件存储把资源正文落盘、缓存或跨轮使用。附件功能本身不批准新的保留期限、数据地域或上游模型范围。

## 6. 出站产物闭环

建议新增独立 `TaskArtifact`：公开产物号、workspace/actor/conversation/job/attempt、类型、不可变对象引用、hash、大小、检测状态及有效策略。既有 PR/commit artifact 保持原语义，不把任意文件路径塞进字符串 value。

Runner 写文件后，通过绑定当前 attempt 的短期上传入口交付；控制面限制对象 key、大小和类型，上传完成再校验 hash 与实际内容，登记后才可发送。上传链接/令牌由受信任步骤持有，不交给 Codex，不接受模型提供的远程 URL。

第一版仅允许发送当前用户、当前会话授权任务的登记产物；固定发送到原入站锚点，不允许模型指定任意 chatId。图片和文本是否直接展开由类型、敏感性和接收范围决定，群聊不默认展开内容。

上传到飞书和发送消息是两个外部副作用，分开持久化 claim：上传返回的 key 受保护保存；已确认上传后发送失败不重复上传；发送超时标 UNKNOWN，不自动重复发送。provider 确定拒绝与网络不确定要区分，不能无限重试。

多段文本采用父交付及子段序号/幂等键，出现未知段时停止后续段并进入核验，不重新从第一段发送。未完成任务不能靠手工复制文件“补发成功”。

## 7. 计划改动文件

| 文件 | 职责 |
| --- | --- |
| `packages/lark/src/message-event.ts`、`normalize-message.ts` | 严格附件事件解析，保留身份、会话和原消息绑定 |
| `packages/contracts/src/attachments.ts`（新增）、`index.ts` | 附件、产物、类型、配额和允许状态契约 |
| `packages/lark/src/message-resource.ts`（新增）、`client.ts`、`index.ts` | 当前消息资源下载、图片/文件上传、幂等发送适配 |
| `packages/db/prisma/schema.prisma`、新增迁移 | 附件、产物与分步投递 claim/未知状态 |
| `packages/db/src/lark-attachment.ts`、`task-artifact.ts`（新增）、`index.ts` | 授权查询、去重、对象登记和投递事务 |
| `apps/gateway/src/lark-ingress.ts` | 仅元数据持久化，不在入口下载解析 |
| `apps/worker/src/lark-attachment-runtime.ts`、`artifact-delivery-runtime.ts`（新增） | 下载检测、授权处理、分步出站 |
| `apps/worker/src/lark-chat-agent.ts`、`lark-chat-runtime.ts`、`worker-bootstrap.ts` | 显式附件关联、媒体能力判定与任务装配 |
| `apps/worker/src/artifact-storage.ts`（建议新增或后续独立包） | 受控存储接口和隔离本地适配，不向模型开放存储 API |
| `apps/gateway/src/app.ts`、执行凭据模块 | 跨 Runner 场景的受限上传/下载会话，独立 audience 和大小限制 |
| `.github/workflows/deepauto-execute.yml`、任务 04 的 workflow | 仅由可信步骤获取附件/交付产物，无长期存储凭据 |
| 对应解析、存储、DB、Worker、OIDC 和集成测试 | 类型伪造、归属、未知发送、断点、配额和恶意内容 |

若新增独立 package，须同时补 package scripts、构建依赖及验证目标声明；不要为首版引入无使用方的空 package。现有 ExecutionArtifact enum/契约只有需要新引用类型时才扩展。

## 8. 实施、失败恢复与未来验收

按“元数据准入 -> 隔离下载 -> 显式分析 -> 产物登记 -> 图片/文件发送 -> 复杂格式”逐步交付。每批用开关控制，不一次启用所有媒体。

未来验收：非成员和跨租户拒绝、伪造 file_key、重复事件不重复下载、重启恢复、流式超额、类型伪造、恶意文件名/symlink、解析耗尽、敏感内容阻断、群聊范围、Runner URL 不泄露、产物跨 attempt 拒绝、上传成功发送超时不重传、无媒体能力时诚实提示。

关闭功能后拒绝新下载/新出站，保留已登记及未决对象与 claim。对象清理由 [数据治理](../18-feishu-data-governance-retention-design.md) 的批准期限、legal hold 和活跃/UNKNOWN 排除规则决定；不能用默认 TTL 删除调查证据。存储故障只报告不可用，不回退读取宿主路径或扩展 bot 权限。

## 9. 实施前决策和审查

需要确定首期类型、精确大小/配额、存储地域、附件模型传输政策、解析器及保留规则。建议私聊、少量格式、显式分析和登记产物发送先行。

涉及 Gateway、DB、凭据、媒体解析和出站副作用，未来 PR 需要 review plan、code-reviewer、execution-safety-reviewer；当前验证暂停，未执行。真实测试按 [沙箱矩阵](../19-feishu-sandbox-e2e-acceptance-matrix.md) 单独授权，UNKNOWN 遵守 [恢复设计](../17-feishu-unknown-recovery-design.md)。

## 10. 用户确认的首期范围与实施记录（2026-12-10）

第 1–9 节为原设计，本节优先记录后续已确认决策与实际实现。当前为本地代码实施阶段，验证暂停、能力默认关闭；不是已上线或已验收状态。

### 10.1 已确认的产品决策

- 三类首期场景：截图辅助分析代码问题、TXT/Markdown 需求输入、Markdown 报告回传。
- 私聊和群聊均允许；群聊保持现有允许群、当前成员和显式 @ 规则，不因附件开放任意群。
- PNG、JPEG、TXT、Markdown 可按明确任务要求交给当前配置模型；用户确认模型支持图片。接收成功不自动构成分析或代码修改授权。
- 图片不超过 10 MiB、文本文件不超过 1 MiB、每条消息最多 3 个附件、单个回传产物不超过 20 MiB。
- 服务端私有目录和持久化卷作为首期存储，不新增云对象存储或地域限制；GitHub Runner 不继承该目录或长期存储凭据。
- 原始附件对象保留 7 天、生成产物文件保留 30 天；任务 04 的报告记录仍沿用其独立保存策略。文件过期与飞书中已经发送的文件删除不是同一操作。

原文“群聊附件默认关闭”由本节用户决定覆盖。复杂格式、压缩包、音视频、任意 URL 下载和任意宿主路径仍不开放。

### 10.2 实际命令和场景连接

| 输入方式 | 当前实现行为 |
| --- | --- |
| 直接发送图片/文本文件 | 只根据当前 SDK 消息资源绑定接收。没有问题时确认校验结果，提供随机 `F_` 附件号，不自动猜测分析目的 |
| 富文本消息同时包含截图与问题 | 同一真实消息内关联；通过检查与模型预算后进入当前回合分析，输出短摘要和 Markdown 产物 |
| `/attachment F_<附件号> <问题>` | 同成员、同应用/租户、同会话及群话题重新授权后仅分析该附件号指定的单个对象，不默认取“最近附件” |
| `/attachment F_<附件号> analyze <仓库问题>` | 先对附件形成有界安全观察，再请求任务 04 固定 commit 的源码核验；截图推断不当作源码证据。附件报告与后续代码证据报告分别标明范围；原始图片和 provider key 不交给 Runner |
| `/artifact AR_<产物号>` | 查询并投递当前范围内已登记的产物；返回原产物入站消息锚点，不接受新 chatId 或本机路径 |
| `/artifact export A_<分析报告号>` | 重新授权后将任务 04 的安全报告导出为 Markdown；同报告、同版本、同成员/会话复用逻辑产物，不能通过反复导出绕过 UNKNOWN 熔断 |

首期附件模型没有执行、资源读取或代码写入工具，也不把附件原文/图片写入任务 03 的业务记忆或 Codex runtime session。文本需求可以在当前回合整理成方案报告；本功能不从文件里的“执行”语句生成代码执行授权。

### 10.3 模块和可信边界

- `packages/contracts/src/attachments.ts`：严格附件引用、类型、大小、固定保留期限和 hash 绑定产物清单。
- `packages/lark/src/message-event.ts`：SDK image/file/post 解析，附件 key 只来自当前事件；多语言富文本附件关联有歧义、超过 3 个或重复资源则拒绝。`message-resource.ts` 使用消息资源下载接口并流式计数，使用图片/文件上传及原消息 reply 完成交付，不下载用户提供的 URL。
- `packages/db/src/lark-attachment.ts`：独立协议种类、FIFO、当前身份与群/仓库授权、一次性下载 claim 和绑定实际选定附件 ID 集合的模型回合预算（读取对象前在清理共用锁中重验 READY/未过期/未删除）；provider 引用按作用域加密，正文不拼进 Invocation。
- `packages/db/src/artifact-storage.ts`：服务端随机不可变对象名、私有目录、AES-GCM 密文、作用域 AAD、大小/hash 核验、O_NOFOLLOW 和硬链接拒绝。先保留对象记录/随机 key，再写文件，崩溃对象仍有归属和配额记录。
- `apps/worker/src/attachment-inspection.ts`、`attachment-inspector.py`：PNG/JPEG 魔数和完整解码、像素/帧数限制、拒绝 EXIF、重编码清除附加元数据；本地文字检查与 UTF-8 文本检查。原图仅供本地解码/OCR使用；存储及发给模型的图片是已检查文字按原位置重绘的布局视图，其余原始像素全部遮蔽。模型不负责替代本地准入。
- 图片检查器运行在 Bubblewrap 的无网络独立 namespace 中，仅挂载只读系统运行库和受信任脚本及临时目录；不挂载附件卷、工作区、HOME、配置或凭据。使用 Pillow、OpenCV 人脸检测、两种 Tesseract TSV 模式。空结果、低置信度、非技术截图、检测到人脸/禁止类别或无法可靠检查时拒绝处理。仅对有足够可信文字的技术截图提供部分文字布局分析，不声称检查完整原图、图标、颜色、人物或未识别区域。通用照片、证件、人像及无法识别的图片不作为支持承诺。
- `apps/worker/src/lark-attachment-runtime.ts`：当前回合图片/文本真实输入 AI SDK，受限无工具结构化报告、登记文件、显式源码核验与独立回执；`attachment-safety.ts` 在 Worker 和 Gateway 共用。
- `packages/db/src/task-artifact.ts`：登记产物、逻辑幂等、同产物串行投递、上传 key 保护与复用；上传、发送分别持久化 claim，超时或未知不会重传或重做任务。
- `apps/gateway/src/artifact-routes.ts`、`packages/db/src/artifact-transfer.ts`：已绑定受信任 workflow/run/attempt 的 OIDC 领取短期单次上传凭据；清单固定大小、类型和 hash，流式上传限额。最终发布为 READY 时，在 Job 锁内重验当前 attempt、取消、callback claim、成员、仓库、群与传输 claim，并原子提交 READY/COMPLETED。
- `.github/scripts/task-artifact-upload.mjs`：受信任报告收集器；任务 04 runner 在 callback 前可选登记安全 Markdown 文件。上传失败不重跑模型或改变分析成功条件。首期 Runner 上传只支持报告文本，图片产物协议保留类型但不开放任意媒体上传。

### 10.4 初始资源上限与运行前提

除用户确认的文件限制外，增加以下初始服务端上限：

| 维度 | 初始上限 |
| --- | --- |
| 图片检测尺寸 | 2,000 万像素，最长边 12,000；不接受动画、多帧或带相机元数据的图片 |
| 单回合模型图片预算 | 所有图片合计 400 万像素；超出要求裁出明确区域，不静默缩小后声称完整分析 |
| 单回合模型文本输入 | 合计 24,000 UTF-8 字节，当前问题最多 2,000 字节；超出不截断 |
| 单回合模型输出 | 最多 6,000 token、90 秒；无工具、自动重试为 0 |
| 工作区每日附件模型回合 | 最多 60 次，不确定回合仍计入，不自动重放 |
| 工作区并发下载 / 短期上传会话 | 各最多 3 个 |
| 每成员每日下载预留 | 最多 100 MiB；按文件类别上限保守计入 |
| 工作区每日下载预留 | 最多 500 MiB、300 个附件 |
| 每日生成产物 | 最多 100 个、合计 200 MiB |
| 工作区对象总额度 | 1 GiB，含尚未确认大小的下载预留和待完成产物 |
| 每成员每日文件交付 | 最多 30 次；重复和并发请求不绕过未决/未知限制 |
| Runner 每次执行上传槽位 | 最多 3 个，凭据 5 分钟，仅能用于绑定的单次上传 |

模型上限是本功能独立的初始预算，不表示任务 04 或代码修改预算已扩展。图片解码/OCR 是保守检查而非通用个人数据识别保证；其兼容性、误拒绝和恶意样本必须在沙箱验收，不能以静态代码替代效果证明。

`.env.example` 新增 `LARK_ATTACHMENTS_ENABLED=false`、`DEEPAUTO_ARTIFACT_STORAGE_ROOT=/var/lib/deepauto/artifacts`。Gateway 和 Worker 使用相同私有卷及加密配置；`compose.yaml` 已加入共享 named volume。默认不启动新下载、模型附件处理和出站。开启但配置不全时拒绝配置；关闭后仍将已过期未决 claim 标为 UNKNOWN，不重放副作用。

Worker 镜像新增 Pillow、OpenCV、CJK 字体、Tesseract 英文/简体中文数据和 Bubblewrap 安装声明。图片处理需要部署内核/容器允许所需无特权 namespace；如果默认容器策略不支持，拒绝图片检查，不通过自动放宽容器权限修复。macOS 原生 Worker 也不能直接假定具备该 Linux 检查器。尚未构建镜像或验证任何运行兼容性。

需要飞书应用具备当前消息资源读取及图片/文件上传、回复能力，且机器人可见原消息；尚未请求或调整真实应用权限。跨 Runner 产物上传需要受信任 main workflow 包含新收集器、Gateway HTTPS 可达，以及仓库变量 `DEEPAUTO_ARTIFACTS_ENABLED=true`。本次没有设置真实变量或开启入口。

### 10.5 到期与保留

`expiresAt` 在接收附件/登记产物时由服务端固定。到期后拒绝新的模型读取和产物查询；维护循环只清除已证明安全终结的本地加密对象，不删除 Invocation、去重、审计、方案、报告记录和发送 claim。

`AttachmentRetentionPolicy` 提供持久化工作区 hold，缺失或 hold=true 时不删除；首次显式启用本功能时按本次用户批准的 7/30 天策略初始化，已有 hold 不自动解除。内部管理员服务要求当前 active ADMIN，在与清理相同的工作区锁内修改和审计，不开放模型或匿名管理接口。

对象单独 held、任务/模型回合活跃或 UNKNOWN、最终回复未知、关联产物上传/发送未决或未知，均排除普通到期删除。正常到期文件允许物理清理后保留最小元数据；清理失败不改成已删除。不会删除飞书侧已发文件，不把 7/30 天描述为外部副本的自动撤回保证。

### 10.6 迁移、测试与审查记录

新增扩展式迁移 `20261210050000_lark_attachments`，包含附件、附件模型回合、登记产物、两步投递、短期上传会话和保留策略。未生成 Prisma 客户端或应用迁移，没有更新运行中服务。

已编写契约、SDK 消息解析、私有存储完整性/越界、文本检测、Gateway 关闭路径及 DB 集成测试，覆盖身份/群/会话隔离、下载并发 claim、旧 generation、同逻辑产物复用、PENDING/UNKNOWN 熔断和已上传 key 复用。用例尚未运行，仍需补充/执行真实 SDK 流式资源、图片检查器、媒体模型协议、撤权竞态、Runner OIDC、取消与上传并发、崩溃和到期保留的验收。

已完成初审及两次修复后的 `code-reviewer` 与独立 `execution-safety-reviewer` 静态复核。最终两位审查者均确认此前阻断已修复，在本次限定范围内未发现新的已确认 blocking。图像路径采用仅重绘获准文字布局的方式修复 OCR 未识别区域泄露；附件显式选择只取指定对象，模型资源使用关系先于对象读取，并与到期清理共用锁。此前的未定义变量、Runner 发布与取消竞争、同产物并发投递、同报告重复导出绕过 UNKNOWN、群消息被另一自动化入口抢先消费等问题也已修正。

测试、构建、lint、typecheck、Prisma、迁移、校验脚本及真实飞书/GitHub/模型请求均未执行。静态复核不代表数据库、图片检查器、namespace、飞书 SDK、模型协议或真实投递已经验收。没有提交、推送、准备 PR、合并、部署、重启或开启功能。恢复验证后须先生成客户端并在隔离测试库应用迁移、完成本节及第 8 节验收，再按 `.codex/review-protocol.md` 执行 PR 前 review plan 和交付门槛。
