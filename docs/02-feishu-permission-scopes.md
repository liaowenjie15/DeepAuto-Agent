# DeepAuto Agent：飞书权限 Scope 配置记录

> 记录日期：2026-10-18  
> 第 2 节是历史勾选记录。办公检索的申请上限以[只读权限分组](../packages/contracts/src/lark-office-read.ts)为准，目标租户当前发布版本和每位用户的授权需分别核对。
> 前置文档：[01-feishu-bot-setup.md](./01-feishu-bot-setup.md)

## 1. 权限模型

DeepAuto 的飞书权限分为两类，不能混用：

| 类型 | Token | 用途 |
| --- | --- | --- |
| 应用身份权限 | `tenant_access_token` | 机器人收发消息、添加 reaction、创建/修改机器人有权访问的文档和表格 |
| 用户身份权限 | `user_access_token` | 用户 OAuth 授权后，按本次申请的 scope 读写自己的私人资源 |

安全边界：

- 用户身份仅用于本人授权范围内的操作。发送回复仍使用应用身份。
- 私人资源的写入必须具备当前操作对应的用户 scope 和资源访问权，明确的聊天指令作为写入意图，并记录审计。
- 应用后台已开通用户身份权限，不代表机器人自动获得所有用户的私有数据；每位用户仍需完成 OAuth 授权。
- 生成授权链接前，请求的每一项权限都应已在应用中开通。授权成功后，操作仍须按飞书实际授予的权限逐次校验。

## 本地凭证配置

- 把项目根目录的 `.env.example` 复制为 `.env.local`，填入 DeepAuto 飞书应用的 `LARK_APP_ID` 和 `LARK_APP_SECRET`。`.env.local` 只留在本机，不能提交到 Git。
- 开发机手工诊断的 CLI 登录与 DeepAuto 的用户连接独立。办公检索使用服务端 OAuth 和逐次隔离的空目录，禁止借用开发机登录态或要求用户在 CLI 再次登录。

## 2. 用户身份权限历史记录

以下为当时记录的权限，不能直接用作当前办公检索的申请清单。现行规则和授权报错排查见第 5.1 节。

### 2.1 OAuth 持久授权

```text
offline_access
```

用途：获取 `refresh_token`，使后端能够在用户首次授权后刷新短期 `user_access_token`，而不是每次访问私有资源都要求用户重新登录。

### 2.2 用户私有文档、云盘、知识库与表格（只读）

```text
docx:document:readonly
docs:doc:readonly
docs:permission.member:readonly
wiki:wiki:readonly
sheets:spreadsheet:readonly
bitable:app:readonly
drive:drive:readonly
drive:file:readonly
drive:drive.search:readonly
search:docs:read
```

用途：读取用户可访问的飞书文档、旧版 Docs、协作者信息、知识库、电子表格、多维表格、云盘文件及文档搜索结果。

### 2.3 用户与通讯录（只读）

```text
contact:user:search
contact:user.base:readonly
contact:contact.base:readonly
contact:department.base:readonly
```

用途：按姓名或邮箱查找成员、解析 `open_id`、读取成员与部门基础资料。

### 2.4 私有聊天与群聊上下文（只读）

```text
im:message:readonly
im:chat:readonly
search:message
```

用途：读取用户可访问的消息、群聊基础信息及消息搜索结果。

> 这些权限只在用户 OAuth 授权后使用；它们不等价于机器人接收实时 `@` 消息的权限。

### 2.5 日历、会议与妙记（只读）

```text
calendar:calendar:readonly
vc:meeting.search:read
vc:meeting:readonly
vc:meeting.meetingevent:read
vc:note:read
vc:record:readonly
minutes:minutes:readonly
minutes:minutes.search:read
minutes:minutes.artifacts:read
minutes:minutes.transcript:export
```

用途：读取用户日历、会议、会议纪要、录制信息、妙记、妙记产物和逐字稿。

### 2.6 飞书任务（只读）

```text
task:task:read
task:tasklist:read
task:comment:read
```

用途：读取用户可访问的任务、任务清单和任务评论。

### 2.7 用户身份写入 scope（本轮新增）

在飞书开放平台的**用户身份权限**中按实际操作申请并发布以下 scope。原有操作申请当前工具所需的权限和 `offline_access`，并保留同用途已有权限。新增权限后需重新授权。第 5 节的办公检索使用独立的集中只读授权。

```text
docx:document:create
docx:document:write_only
base:app:create
base:record:create
base:record:update
base:record:delete
base:table:create
base:table:delete
base:field:create
base:field:update
base:field:delete
space:document:move
space:document:delete
docs:permission.member:create
docs:permission.member:delete
```

当前服务端实际开放的写工具是 Docx 文本追加和 Base 记录创建、修改、删除；分别使用 `docx:document:write_only`、`base:record:create`、`base:record:update`、`base:record:delete`。其余 scope 仅是后续对应操作的申请清单，当前没有暴露相应工具。

## 3. 应用身份权限：聊天 MVP 必需项

下面这些是机器人本身使用 `tenant_access_token` 运行聊天闭环所需的权限，应在 **权限管理 → 应用身份权限** 中配置：

```text
im:message.p2p_msg:readonly
im:message.group_at_msg:readonly
im:message:send_as_bot
im:message.reactions:write
```

对应能力：

| Scope | 能力 |
| --- | --- |
| `im:message.p2p_msg:readonly` | 接收用户私聊机器人的消息 |
| `im:message.group_at_msg:readonly` | 接收群聊中用户明确 @ 机器人的消息 |
| `im:message:send_as_bot` | 以机器人身份发送/回复文本、状态卡片和通知 |
| `im:message.reactions:write` | 添加或删除消息表情回复 |

聊天权限之外，还必须在 **事件与回调** 中使用长连接并订阅：

```text
im.message.receive_v1
```

`im.message.receive_v1` 是事件，不是 scope；权限勾选完成后仍必须订阅该事件并发布应用版本，后端才会实际收到消息。

### 反馈群免 @ 与只读调查

接收未 @ 机器人的群消息还需要应用身份的「获取群组中所有消息」权限（`im:message.group_msg`）。工作区管理员可在当前应用和租户的允许群中指定一个反馈群。未配置或已清除时，群聊仍须明确 @ 机器人。

仅活跃成员在反馈群新发的文字、富文本、图片和文件可免 @，含附件的消息仍须通过附件准入。已有话题的回复和对其他消息的回复均须 @ 机器人。显式 @ 始终沿用原流程，同一消息只保留首次分流结果。

默认从群内第一条受理的反馈开始计时，10 分钟内最多自动调查 5 条。管理员可调整该群的限额和窗口时长。超限时只登记并在原话题提示一次。重复投递不重复计数，既往只登记的反馈和超限反馈均不补跑。

入口保存定位信息和审计事实，仅对首次受理调查的消息加密保存内容摘要，不保存反馈原文。重投不覆盖摘要，历史消息不回填。飞书的更新标记无法单独说明内容发生了变化。调查只按消息标识回读原发送人的本条根消息，核对消息类型、正文、富文本链接和附件引用。只要存在首次摘要，无论是否标记更新，都必须核对一致。历史消息缺少摘要时仅接受明确未更新的消息。已撤回、摘要解密失败或无法核对时停止调查。

Worker 在原消息上添加处理表情并回复一张状态卡片，后续进度和结论更新同一张卡片。首卡送达无法确认时停止调查，不自动补发。每次读取和交付都要复核原群及成员资格。不读取群历史，不直接访问消息里的网址，不解析控制命令。附件沿用现有的类型、配额、加密和保留策略，仅限本次调查使用。截图只使用通过检查的文字布局，无法核实原图颜色或未识别区域。

反馈群可直接发送 GitHub Actions 运行、指定轮次、任务或步骤的链接。纯链接也能查询，富文本中的重复目标只查一次，目标冲突时请发送人明确一个目标。仅能查询本人在当前工作区和指定仓库发起的 DeepAuto 代码开发、仓库分析或独立 PR 评审。查询和交付时均须核实原成员、GitHub OAuth 绑定和当前仓库写权限。无法确认归属或权限时统一提示调查范围受限，不透露任务是否存在。

反馈群还支持飞书多维表格的单条记录链接和记录分享链接。机器人须有多维表格读取权限和目标记录的实际阅读权限，分享链接还需能解析分享元数据。此入口仅按消息指定的坐标动态读取一条记录，不要求发送人授权飞书个人 OAuth，不使用普通聊天的 Bot 资源名单。不接受整表或视图，不遍历、搜索或写入记录。每次读取前复核原成员和反馈群，审计只登记授权阶段和操作类别。

约定可选字段 **GitHub Actions 链接** 填写单个运行网址或超链接，以实际链接为准。字段缺失或为空时仅提示已定位并请发送人补充运行链接。同一消息另有运行链接时可独立查询，不推断二者存在关联。字段有值时须与消息中的运行、轮次、任务及步骤相容，再按上述本人查询规则调查。无法核实或有冲突时停止。表内数据不进入模型、卡片或审计。加密回执只额外保留记录坐标和关联目标摘要，交付前重新读同一记录并核对关联，权限或关联变化时不展示原结论。

群卡片只显示脱敏状态、检查统计、失败阶段及排查建议。只发链接或运行尚未结束时，由程序直接汇总。附带描述或附件的终态查询可让模型结合本条材料和脱敏证据给出建议。运行查询不启动源码分析、重跑、取消、评审或发布操作。可信绑定和失败步骤的核对规则见[统一执行文档](./23-unified-agent-execution.md#旧任务与可信绑定)。

调查需要已有的 Worker 模型配置。普通反馈仍由模型根据本条材料给出结论、请求补充信息或建议核查源码。仅在仓库分析已开启、目标仓库获准、原发起人的 GitHub OAuth 绑定和当前仓库权限均有效时，才将问题摘要提交给固定版本的只读分析。无法取得授权时仅分析反馈材料。派发和交付时复核授权，群里只展示通过检查的摘要，不交付完整报告，不创建产物，不修改代码、创建 PR 或写入多维表格。

## 4. 后续由 bot 执行写操作时再配置的应用身份权限

以下 scope 对应 DeepAuto 后续写操作。可以提前在应用身份权限中申请，但后端在对应工具实现、审计和确认机制完成前不得向 Agent 暴露。

```text
docx:document
docs:doc
drive:drive
drive:file
wiki:wiki
sheets:spreadsheet
bitable:app
```

| Scope | 后续能力 |
| --- | --- |
| `docx:document` / `docs:doc` | 创建、读取、编辑飞书文档 |
| `drive:drive` / `drive:file` | 创建、组织、上传、下载云盘资源和附件 |
| `wiki:wiki` | 在知识库中创建和管理节点 |
| `sheets:spreadsheet` | 创建和修改电子表格 |
| `bitable:app` | 创建和修改多维表格、字段和记录 |

### 4.1 文档评论与卡片回调

飞书开放平台的已发布版本应使用长连接订阅 `drive.notice.comment_add_v1`，并在回调配置中启用 `card.action.trigger`。应用需要文档事件订阅、文件权限检查和回复评论的能力（`docs:event:subscribe`、`docs:permission.member:auth`、`docs:document.comment:create`）。须对目标文件实际开放机器人评论权限。启动时只读检查已发布版本，事件清单不能证明卡片回调已经生效，自检不可用也不阻断 IM。

用户在文档、新版文档、表格、多维表格、幻灯片或文件的评论及回复中明确 @ 机器人后，系统以作者本人 OAuth 检查文件可见性并定位所提及的条目（`docs:permission.member:auth`、`docs:document.comment:read`）。缺少授权时在私聊引导补授权，完成后重新提及。只允许使用该条目和必要的选区引用，其他回复、引用和链接均不能授予执行权限。禁止用机器人替代作者读取，禁止持久化评论原文、引用或原始事件。

原评论区只发固定结论，详细答复、授权和计划确认留在发起者的私聊话题。两个渠道分别记录投递结果，结果未知时不重发。合并卡片的群成员可见性判断需要群成员读取权限，无法确认可见性时另发负责人私聊。合并边界见[人工合并决策](./21-feishu-github-oauth-codex-pr-automation-design.md#61-飞书真人点击合并)。

## 5. 聊天运行规则

飞书长连接由 Gateway 通过 Redis 租约启动。同一应用、租户与工作区只允许租约持有者接收事件，失租即关闭接收端。部署时须将同一应用的 OAuth 回调登记为 Gateway 对外可访问的 HTTPS 地址，路径为 `/callback`。

### 内部团队原生 Agent

默认关闭。工作区管理员私聊发送「开启飞书云端执行」代表信任 GitHub 托管的临时执行环境，范围为当前应用和租户的活跃成员及准入群。关闭云端执行会停止新准入并撤销尚未领取的写入权限。个人读取仍须独立开启办公检索并完成本人只读授权。更换授权仅对后续新请求生效。

同一应用的历史授权可能累积。办公用途在[换证](https://open.feishu.cn/document/authentication-management/access-token/get-user-access-token)时显式限定为服务端一次性记录中的只读范围，在[每次续期](https://open.feishu.cn/document/authentication-management/access-token/refresh-user-access-token)时只申请该版本上次保留且仍符合策略的权限。单次操作的最低要求不能代替整个连接的范围。续期只消费一次刷新凭据，结果未确认时禁止重放。

云端核对完整实授集合，必须含离线授权和至少一项业务读取权限，且不能多出任何一项。飞书裁剪范围后只保留实际获得的部分。即使办公连接已保存，额外权限、身份不符或缺少只读证明都会阻止云端取用。普通续期不能为旧连接补发云端资格。已使用私人来源的运行在授权失效后不得继续交付。

私聊「飞书授权状态」可分别查看两个开关、本人连接、只读验证和文档检索权限，查询不发起刷新或访问资料。只有当前回调能确认实授超出申请，遇到这种提示由管理员核对范围。历史连接未通过验证时，使用新流程私聊「重新授权飞书」。刷新结果未确认时也须建立新连接。无需重复点击旧链接。

Bot 共享读取限原会话中可证明发起人有权查看的上下文。本人授权只给这次查询进程。原生 Shell 无权取得 Bot 发送能力、选择其他身份或改变收件人。原生执行的缺权提示只给本人，不能借 Bot 补读。原有写入和评论授权不适用。

管理员私聊「启用飞书云端执行新版」前须先开启云端执行。版本切换时写入范围为空，私聊「恢复飞书云端执行只读版」可回退。新版单独使用「设置飞书云端写入范围」和「清空飞书云端写入范围」维护全量授权。管理入口只接受[受信范围](../packages/contracts/src/native-write.ts)中的本工作区活跃成员、本人私聊或准入群和目标资源摘要。群只可指向已核准的共享位置。资源标签须可在对应会话公开。管理员必须在配置前核实受众、发起人资格与应用权限。每次替换均使在途任务未领取的旧授权失效。旧消息和首次准入时未获授权的请求不会被补权。

已有 Base、Docx、Sheets 的写入在每次领取前，使用将要签发的同一应用身份调用官方编辑权限接口。核验所需的资源定位符仅用于这次请求，须与准入摘要一致。核验期间发生撤权或取消也不发放。目录和表单不属于该接口支持的资源类型，须精确授权目标并由飞书在执行时鉴权，不能据此声称已核实新资源的归属、用户编辑权或表单提交结果。

用户身份仅限读取，使用私人来源后禁止向共享目标写入。Bot 的业务身份、原卡更新权和最终交付权分别核验。写入只交给同一 Runner 上的独立官方 CLI 进程，应用在目标系统的实际权限仍由飞书校验。权限不足不换身份、目录或收件人。对无法证明范围的命令，一律停止。官方 CLI 默认允许覆盖已有单元格，新版普通写入显式禁用覆盖。只有明确允许覆盖、核准实际矩形并经高风险确认后才可覆盖。

### 5.1 本人授权的办公检索

办公检索默认关闭。升级时先停止旧版 Gateway 和 Worker，应用数据库迁移，再启用同版本的新服务。新旧版本对连接唯一性的定义不同，混跑可能选错授权用途。已有写入和评论连接保留，升级前发出但尚未完成的授权链接缺少应用和发起人绑定，须重新申请。

管理员在开放平台发布[只读权限分组](../packages/contracts/src/lark-office-read.ts)中所需的用户身份权限，确认应用可私聊目标成员，再私聊机器人发送「开启飞书办公检索」。开关只影响当前工作区、应用和租户。私聊发送「关闭飞书办公检索」可以停止后续检索，不会撤销其他用途的连接。

飞书[授权页报错 20027](https://open.feishu.cn/document/common-capabilities/sso/api/obtain-oauth-code)时，先将授权请求的权限与该应用已发布的用户身份权限逐项比对。只要有一项未开通，整个授权就会被拒绝。[获取会议详情](https://open.feishu.cn/document/server-docs/vc-v1/meeting/get)允许任选一项会议信息权限，授权链接只请求已选的那一项。调整清单后重新发送「授权飞书」获取新链接，刷新旧页面不会改变原请求。

用户可以私聊发送「授权飞书」，也可以直接在私聊或获准群内 @ 机器人提问。首次需授权时仅向本人发送链接，五分钟内由本人完成后，原查询按回调恢复时间重新排队一次。授权等待不占用会话，可通过原会话的取消命令终止。等待超期后仅私聊提示本人本次未开始检索。回调过期、换错账号或取消后，重新发起请求。已有有效授权无需逐项确认。私聊「飞书授权状态」可查看实际覆盖范围，「补充飞书授权」用于补充或更新授权，「解除飞书授权」只删除 DeepAuto 的办公检索连接和临时引用，停止待处理的检索。单独的写入或评论连接仍保留。

例如「把上周项目群的决议、会议纪要和我还没完成的任务对一下」可触发多次检索。Agent 可按需选择只读工具，查询文档、知识库、表格、通讯录、聊天、会议、纪要、妙记、任务和日历。每次操作受实际授予范围和当前资源权限限制。缺少权限、超出预算或上游失败须说明覆盖范围，不能据此断言不存在资料。搜索命中、消息内容、Skill 和工具回执均不授予写权限。需要执行变更时仍须进入原有写入链路。

服务端依据**进入模型的全部来源**选择交付渠道。只有每一份来源都是可核对的 Docx 或普通电子表格，且发送前逐份查到原群直接拥有查看或更高权限，才允许在原群回复正文。搜索摘要、跨来源查询中无法证明的资料、Base、聊天记录、会议、任务、日历、追问及任何不确定情况均只给发起人私聊。一对一历史始终私聊。仅在私聊确认送达后，原群才可收到固定提示。未知结果不重发，不改投其他渠道。追问的临时引用边界见[飞书数据治理](./18-feishu-data-governance-retention-design.md)。

运行中可回复原问题或状态卡补充条件。群内须由原发起人在同一话题再次 @ 机器人。发送「任务状态」或「取消任务」可查询或停止，也兼容 `/status`、`/cancel` 和单独一条纯文本 `/kill`。通用任务控制关闭时，这些操作只针对能定位到的本人办公任务。群卡仅展示通用阶段，来源和具体缺口只在私聊展示。停止与投递的先后关系见[办公检索执行边界](./23-unified-agent-execution.md#飞书本人授权的办公检索)。

管理员可以在私聊查看、调低或恢复当前工作区、应用和租户的办公检索预算。发送「查看飞书办公检索预算」查看当前值，发送「设置飞书办公检索预算」获取格式说明。变更只对新交接的任务生效。关闭办公检索会终止尚未领取正文发送权的检索，不会撤回已发出的请求。

### 5.2 原有单资源与写入路径

原有私聊读取仍须由当前消息唯一指定 Docx、Wiki 解析的 Docx 或 Base 表，核验当前成员及本人用户授权。受限 Bot 资源操作需要 Worker 单独批准资源，不能替代私人读取。普通回复沿用原回执规则。只有 `OPERATOR` 与 `ADMIN` 可执行 Docx/Base 写入，每条消息最多一次，写前持久化加密变更与审计。Base 删除先保存同会话目标与载荷哈希，必须由同一成员在 10 分钟内发送包含“确认删除”及相同资源标识的新消息。结果未知不自动重试。

## 6. 与非飞书能力的边界

以下能力不能通过飞书 scope 配置获得，需要独立集成和独立权限模型：

| 能力 | 需要的配置 |
| --- | --- |
| 拉取仓库、改代码、创建 PR | GitHub App / GitHub OAuth / Fine-grained PAT 与仓库授权 |
| PR 代码审查 | GitHub API、CI 与 Agent 工具权限 |
| 发邮件、邮件报告 | Google Workspace OAuth / Gmail API 或外部邮件服务 |
| Agent 并发、线程 pending、幂等 | Redis / 数据库 |
| 用户 OAuth token 加密保存 | 数据库与应用加密密钥 |

## 7. Codex 办公试点

| 操作 | 召唤者的 OAuth 和资源权限 | Bot 应用和资源权限 |
|---|---|---|
| 共享 Docx | `docs:permission.member:auth`，飞书确认可查看消息指定文档 | `docx:document:readonly`，测试文档授权给同一 Bot |
| 私聊 Docx | `docx:document:readonly`，当前 OAuth 的 open ID 与租户匹配，文档由本条消息唯一指定 | 由召唤者身份完成整次读取 |
| 创建 Docx | `docx:document:create`、`drive:drive.metadata:readonly`、`docs:permission.member:auth`，确认试点目录所有者或编辑权 | `docx:document:create`、目录元数据和权限校验权限，Bot 对该目录可写 |
| 转让 Docx | 原发起人和原会话的一次确认，继续满足该目录的权限要求 | 文档由 Bot 持有，应用 scope 包含 `docs:permission.member:transfer` 或开放平台接口列出的等价权限，转让后读回所有者 |
| 新增文本字段 | `bitable:app:readonly`、`docs:permission.member:auth`，试点表编辑权与管理员已验证的字段管理权同时成立 | 对测试 Base 有编辑权，开通读取 Base、读取表结构和 `base:field:create` 所需的 scope |

两类写入都要求当前工作区成员仍为 `OPERATOR` 或 `ADMIN`。Base 启用高级权限、目录权限无法验证或应用 scope 缺失时拒绝本次调用。飞书平台按写入端点核对应用 scope，资源权限由 Gateway 在写入前重新核验。转让固定给原发起人，`remove_old_owner=false`、`old_owner_perm=full_access`、`stay_put=true`。

管理员应先在飞书开放平台发布所需权限。用户通过机器人私聊 `/office-authorize` 更新 DeepAuto 授权。该入口同时请求保留同一连接此前已登记的授权范围。请在 5 分钟内完成 OAuth，再回原会话重发请求。Bot 使用匹配接收消息应用的独立 CLI profile，用户 OAuth 仅用于 Gateway 侧的读取及权限核对。每条用户身份 CLI 命令使用独立的空配置目录。
