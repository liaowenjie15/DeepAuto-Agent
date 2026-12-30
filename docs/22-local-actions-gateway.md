# 本机 Gateway 与 GitHub Actions 回连

本手册适用于第一阶段的 Mac 原生应用。PostgreSQL 和 Redis 由专用 Compose 项目运行，Gateway 与 Worker 分别用 Bun 启动。GitHub 托管 Runner 在临时只读环境运行 Codex CLI。回连沿固定 HTTPS 域名进入同一个 Gateway 运行时。

**本次仅解除第一阶段首次 L0 独立验收的项目级暂停。** 会话仍有暂停要求时不执行。获授权的测试 Agent 可在隔离副本中按锁文件安装依赖、拉取测试镜像、创建专用 PostgreSQL 和 Redis 实例，执行基础检查及 A 至 F 组。外部业务服务一律使用模拟实现。L1 至 L3 继续暂停，须另行授权。

开发委托不含修改真实配置、迁移真实库、外发消息、付费运行、调整 GitHub 权限、提交或发布 PR、合并及生产部署。每次真实操作先确认工作区、环境归属、域名、预算、允许次数和维护窗口。

| 级别 | 使用环境和前提 | 能得出的结论 |
| --- | --- | --- |
| L0 · A01–F07 | 无真实配置的隔离副本，空白测试库和 Redis，合成数据和模拟外部服务 | 基础检查及本地行为 |
| L1 · G01–G03 | L0 通过，获准的非生产工作区、固定仓库、受控域名、外部只读请求、模型额度和一次派发 | 同一执行的一次真实合成闭环 |
| L2 · G04 | L1 通过，获准重启专用服务和再次派发 | 相同固定域名跨重启仍可用 |
| L3 · H01–H03 | L1 通过，另有飞书授权，明确应用、成员、会话、文本、发送次数及回执范围 | H01 验证授权群 @ 原消息，H02 私聊和 H03 同线程连续提问分开记录 |

旧版问答分诊只对指定试点成员开放，不扩大办公和代码任务权限。不能把一条成功问答外推到其他成员、群或消息。运行中补充与独立问题按[问答准入与分诊](23-unified-agent-execution.md#飞书项目问答的准入与分诊)区分。补充沿用原执行，不恢复原生 CLI 会话。[内部飞书原生执行](23-unified-agent-execution.md#内部飞书原生执行)复用受限监听，独立授权、核对和结算。

## 一、首次准备

### 选择实例和端口

记录专用项目名的内部代号、启动方式、端口是否空闲、卷归属是否明确、工作区是否获准、各能力是否启用。只在授权的本机保管实际配置。不要复制连接串、用户信息、密钥、问答、环境转储、原始事件或日志到报告。

| 方式 | 地址和端口 | 使用边界 |
| --- | --- | --- |
| 原生主监听 | `127.0.0.1:7681` 为示例，源码缺省 `3000` | OAuth、Webhook 等原服务保留。禁止向本次隧道暴露主监听 |
| 原生受限监听 | `127.0.0.1:7682` 为示例，缺省关闭 | 仅此端口接收本次隧道流量。启用时主监听也必须是 `127.0.0.1`，端口为不同的 1–65535 十进制整数 |
| 已有全容器方式 | 容器内 Gateway 监听 `0.0.0.0`，宿主回环默认映射 `7681`，容器内依赖名为 `postgres`、`redis` | 继续沿用原 profile。容器内回环无法通过普通宿主映射直连。不要把原生专用变量放进容器共用的 `.env.local`。全容器隧道需另行确认网络隔离方案 |
| 专用非生产依赖 | `127.0.0.1` 上由 `POSTGRES_PORT`、`REDIS_PORT` 决定，默认 `5432`、`6379` | 显式分配空闲端口和专用项目。沿用已有专用实例时保持原项目、原卷和访问配置 |
| 自动化测试 | `127.0.0.1:5433` 的 `deepauto_test`、`127.0.0.1:6380` 的独占 Redis | 仅 L0。日常开发、自动化测试和真实合成实例分开。真实 Runner 不使用自动化测试库 |
| 公开入口 | 已获准的 HTTPS 根 origin，通常为 443 | 隧道客户端从本机连出。无需设置路由器端口转发。禁止临时公开主监听 |

准备仓库锁定的 Bun 1.4.2、Node 22.23.3、Docker Compose 和已有可信的隧道客户端。工具版本若有变化以当前根 package.json 为准。Docker 引擎运行时，主 Compose 的 PostgreSQL 和 Redis 采用 `restart: unless-stopped`。此策略无法唤醒电脑或启动 Docker 引擎。不要接管其他项目、清库或删除卷。

只读确认 `liaowenjie15/DeepAuto-Agent` 的仓库数字 ID 为 `1423344804`，目标工作区已经启用该仓库。确认 `main` 上存在所选工作流，Actions 可用，GitHub App 已安装并对该仓库具备 Actions 派发和读取权限。缺项记为 BLOCKED。不要更换仓库或分支、使用个人凭据补位、扩大权限、自动创建用户或绑定身份。

| 能力 | 工作流 | OIDC audience | 受信 Run 标题 |
| --- | --- | --- | --- |
| `codex.smoke.v1` | `codex.yml` | `deepauto-codex-smoke-v1` | `DeepAuto Codex smoke <execution-id>` |
| `codex.feishu-qa.v1` | `deepauto-feishu-codex.yml` | `deepauto-codex-feishu-v1` | `DeepAuto Feishu Codex <execution-id>` |
| `codex.feishu-agent.v1` | `deepauto-feishu-agent.yml` | `deepauto-codex-feishu-agent-v1` | `DeepAuto Feishu Agent <execution-id>` |
| `codex.feishu-native.v1` | `deepauto-feishu-native.yml` | `deepauto-codex-feishu-native-v1` | `DeepAuto Feishu Native <execution-id>` |

以上能力均使用 GitHub 已验证的 issuer、精确工作流引用、`refs/heads/main`、`workflow_dispatch` 和首次 `run_attempt=1`。工作流输入只包含 `execution_id` 和一次性 `bootstrap_capability`。禁止把长期凭据、模型正文、用户令牌或数据库地址放入输入、日志、环境输出、摘要和产物。原有办公工作流与飞书问答共用域名配置，各自保持独立授权。

### 按角色配置

配置文件仅存于授权本机。这里只给出字段名和用途。Gateway 用 `.env.gateway.local`，Worker 用 `.env.worker.local`，烟测命令用 `.env.smoke.local`。从仓库根目录使用 `DEEPAUTO_ENV_FILE` 配合 `bun --no-env-file`。dotenv 使用 `override: false`，包括空值在内的同名 shell 变量会优先。启动前在受控干净 shell 排除覆盖项，不打印环境。切换文件后需由操作者按维护流程重启对应进程。

| 配置名 | 角色 | 填写要求 |
| --- | --- | --- |
| `DATABASE_URL` | 三端，飞书无需烟测 CLI | 同一专用非生产数据库、端口和 schema。明确指定数据库名、角色及本机地址，不靠默认目标 |
| `REDIS_URL` | Worker，启用飞书时还包括 Gateway | 同一专用回环地址、端口和 Redis DB。纯 smoke 的 Gateway 不需要 Redis |
| `DEEPAUTO_EXECUTION_QUEUE_NAME`、`DEEPAUTO_EXECUTION_CONTROL_QUEUE_NAME` | Worker | 保持执行和控制队列分开。默认分别为 `deepauto-execute`、`deepauto-execution-control`，其他角色如声明则应一致 |
| `GITHUB_WEBHOOK_SECRET`、`GITHUB_WORKSPACE_ID`、`GITHUB_BOT_MENTION` | Gateway | 保留原启动校验。Webhook 不在新端口开放 |
| `DEEPAUTO_GATEWAY_HOST`、`DEEPAUTO_GATEWAY_PORT`、`DEEPAUTO_ACTIONS_INGRESS_PORT` | 原生 Gateway | 依次使用回环主机、主端口、专用端口。移除专用端口变量可关闭新监听。空字符串无效 |
| `DEEPAUTO_ACTIONS_TRACE_ENABLED` | 原生 Gateway | 默认 `false`。仅合成验收窗口可设为 `true`，结束后关闭，日志只留本机 |
| `GITHUB_APP_ID`、`GITHUB_APP_INSTALLATION_ID`、`GITHUB_APP_PRIVATE_KEY`、`GITHUB_BOT_USER_ID` | Worker | 已安装的应用与 Bot 身份。保留现有最小权限 |
| `DEEPAUTO_GITHUB_REPOSITORY`、`DEEPAUTO_GITHUB_REPOSITORY_ID` | Worker | 固定目标仓库及不可变数字 ID |
| `DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID` | Gateway、Worker、烟测 CLI | 三端同一授权测试工作区，不能按首条记录推断 |
| `DEEPAUTO_CODEX_SMOKE_GATEWAY_URL` | Gateway 和同名 Actions 仓库 Variable | 合成回连的受控 HTTPS origin。Worker 不需要此变量 |
| `DEEPAUTO_CODEX_FEISHU_GATEWAY_URL` | Gateway、Worker 和同名 Actions 仓库 Variable | 三方一致。Worker 用它启用回执处理。问答与办公共用，需一起排空和切换 |
| `DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL`、`DEEPAUTO_CODEX_UPSTREAM_API_KEY`、`DEEPAUTO_CODEX_MODEL`、`DEEPAUTO_CODEX_SESSION_TOKEN_SECRET` | Gateway | 完整 HTTPS Responses SSE 配置和至少 32 字符的签名材料。纯烟测无需复制给 Worker。启用问答分诊时 Worker 需独立配置已授权的 Responses 地址、凭据和模型，沿用聊天所需 OAuth 重定向地址，不需要会话签名材料 |
| `LARK_APP_ID`、`LARK_APP_SECRET`、`LARK_TENANT_KEY`、`LARK_WORKSPACE_ID`、`LARK_TOKEN_ENCRYPTION_KEY`、`LARK_ALLOWED_GROUP_CHAT_IDS` | 飞书 Gateway 和 Worker | 同一应用、租户、工作区、密钥和授权群集合。成员已激活并绑定本人飞书身份 |
| `LARK_BOT_OPEN_ID`、`LARK_OAUTH_REDIRECT_URI` | 飞书 Gateway | 保留原 `/callback` 与主端口校验。已有直答配置继续在 Worker 保留其所需 OAuth 设置 |
| `LARK_CODEX_PILOT_ENABLED`、`LARK_CODEX_PILOT_MEMBER_ID`、`LARK_CODEX_PILOT_CHAT_ID`、`LARK_CODEX_PILOT_TEXTS` | 飞书 Gateway | 默认关闭。启用时必须指定活跃成员和已准入的群。未配置问句时按自然语言分诊，每条最多 1000 字符。配置 1–10 条纯文本 JSON 数组或原单条 `LARK_CODEX_PILOT_TEXT` 时仅逐字匹配才可分诊，数组优先 |
| `LARK_REACTION_DEEPSEEK_API_KEY` | 飞书 Worker，可选 | 仅供升级前未处理的问答表情沿用原策略。新分诊消息的表情由第一步选择 |
| `LARK_CODEX_OFFICE_ENABLED` 及原有办公配置组 | 已有办公 Gateway | 保留[办公试点配置](05-cli-runtime-github-actions-harness-architecture.md#14-任务三--飞书办公试点)，不为通信测试新增办公权限 |

两个专用地址可共用一个固定域名，例如占位 origin `https://gateway.example.test`。只接受 HTTPS 根地址，可省略末尾斜杠，无用户信息、子路径、查询和片段。按 `URL.origin` 比较。Gateway 自行生成 `/codex/proxy/v1`。保留 `DEEPAUTO_GATEWAY_URL`、`DEEPAUTO_CODEX_PROXY_PUBLIC_BASE_URL`、OAuth 与其他 Webhook 原值。

### 准备构建和依赖

只在确认专用项目、端口和卷归属后使用。若已有专用实例，则沿用它的原配置。Compose 自身会读取其环境，使用前确认项目与端口相关变量来源。

```sh
bun install --frozen-lockfile
bun run build
docker compose -p "${PHASE1_PROJECT:?请指定已确认归属的专用项目名}" -f compose.yaml up -d --wait postgres redis
bun --no-env-file scripts/actions-doctor.ts --profile smoke --scope config
```

在授权非生产库先确认目标、备份和迁移权限。若已应用所需迁移，跳过并记录。否则由有权操作者执行下列命令。不要让缺失配置时的 Prisma 缺省值决定目标。本阶段无需新增迁移。

```sh
bun --env-file=.env.smoke.local run --cwd packages/db migrate:deploy
```

## 二、启动与接入

首次接入保持飞书试点关闭，隔离无关业务流量。复用现有飞书环境时，安排已授权、无在途任务的维护窗口。各进程使用独立终端。

1. 先启动 Gateway。第二端口绑定失败时进程回收已启动的监听和运行时并以非零退出。查清占用方，不能改为暴露整个主端口。

   ```sh
   DEEPAUTO_ENV_FILE=.env.gateway.local bun --no-env-file apps/gateway/dist/main.js
   ```

2. 首选用户持续控制的 ngrok 固定域名或已有命名隧道。先确认当前客户端版本支持参数，变量只含本次批准的 HTTPS origin，再按对应语法启动。不要把凭据写进命令。

   ```sh
   ngrok http 127.0.0.1:7682 --url="${APPROVED_HTTPS_ORIGIN:?请指定已授权固定域名}" --inspect=false
   ```

   其他客户端应记录等价设置。关闭原始请求检查、供应商流量留存、缓存、自动重试和重写。支持 POST、认证头、取消、SSE 和长请求。不能依赖浏览器确认页、登录 Cookie、重定向或关闭 TLS 验证。办公已启用时须覆盖其长请求窗口。

3. 先做本地自检。仅在域名归属和外部只读请求已获确认时做公开检查和比对。真实飞书前换用 `feishu` 配置检查。若配置了不属于本次授权的积压任务，维持 Worker 停止并交由环境负责人处理。

   ```sh
   bun --no-env-file scripts/actions-doctor.ts --profile smoke --scope local
   bun --no-env-file scripts/actions-doctor.ts --profile smoke --scope public --compare-actions
   bun --no-env-file scripts/actions-doctor.ts --profile feishu --scope public --compare-actions
   ```

4. 仅在依赖、域名和队列范围明确后启动 Worker。保留原飞书长连接和领导租约。自检按需使用，不在派发前额外发健康请求。

   ```sh
   DEEPAUTO_ENV_FILE=.env.worker.local bun --no-env-file apps/worker/dist/main.js
   ```

### 路径与授权

| 方法 | 受限监听完整路径 | 约束 |
| --- | --- | --- |
| GET | `/healthz` | 静态 `{"status":"ok"}`，响应头 `X-DeepAuto-Ingress: actions-v1` 和 `Cache-Control: no-store`。原主监听无专用标记 |
| POST | `/github/actions/executions/:executionId/bootstrap` | OIDC 和一次性领取，绑定原 Run 第一次尝试 |
| POST | `/github/actions/executions/:executionId/codex/session` | 活跃执行和已绑定 Run 才可取得短期会话 |
| POST | `/codex/proxy/v1/responses` | 保留 120 秒空闲超时、上游状态、媒体类型、流和取消。Gateway 指定模型和可信指令，关闭存储。烟测与普通问答禁用工具 |
| POST | `/codex/proxy/v1/feishu-agent/tool` | 飞书问答代理已配置时转交。仅限当前 Agent 执行及轮次查阅内置 Skill 或命令说明 |
| POST | `/github/actions/executions/:executionId/native/claim` | 按本次原生运行的 OIDC 与受信提交核验上下文、读取身份、命令回执或一次性交付 |
| POST | `/github/actions/executions/:executionId/native/responses` | 仅限同一原生执行在预算内进行模型续轮。每次独立验证 OIDC，不复用旧问答会话 |
| POST | `/github/actions/executions/:executionId/callback` | 同一 Attempt 的一次性结果。接受 202，合法格式的重复或失效回调 409 |
| POST | `/codex/proxy/v1/lark-office/tool` | 仅办公配置完整时转交原鉴权，230 秒空闲超时 |

仅接受单段 `[A-Za-z0-9_-]{1,128}` 执行 ID，不接受查询、额外路径或其他方法。未匹配返回 404。两个监听共享同一运行时，不能凭端口、Host、代理头或传入的 ID 推断授权。OAuth、Webhook、PR Review、管理和调试路径不向本次隧道开放。

### 读懂自检

`--profile smoke|feishu` 指定能力，`--scope config|local|public` 默认为 config。可用 `--gateway-env`、`--worker-env`、`--smoke-env` 指定本机配置文件路径，缺失时不回退。飞书模式不读取烟测文件。命令只描述本次解析的配置，无法确认运行中的进程已重载。

| 范围 | 允许访问 | 判断边界 |
| --- | --- | --- |
| config | 角色文件和继承值 | 核对端口、完整配置、目标库、schema、Redis DB、队列、工作区、仓库与身份。无网络和子进程，不启动运行时 |
| local | 额外连接明确指定的回环数据库、Redis 和两个本机 HTTP 端口，每项最多 3 秒 | 各角色只读查询所需表列和授权工作区的启用仓库，开启飞书试点时另查活跃成员绑定。Redis 只做连接与 PING。HTTP 只 GET 健康路径 |
| public | 额外请求一次所选 HTTPS origin 的 `/healthz`，最多 5 秒 | 校验证书、200、JSON 和专用响应头，不携带身份、不跟随跳转。不能据此判定模型可用 |
| public 加 `--compare-actions` | 额外非交互式调用 `gh variable get` 读取固定仓库的一项同名 Variable，最多 10 秒 | 不读取 Secrets、不列举、不修改。确认缺失或不一致为失败。无客户端、无权或缺失原因不明记 BLOCKED，由获准操作者补充独立证据 |

自检输出单个 JSON。各检查只含 `name`、`status`、`reason`、`durationMs`。状态为 PASS、FAIL、BLOCKED 或 SKIPPED。退出 0 仅说明选中项已完成。退出 1 表示存在确定失败，优先于阻塞。退出 2 表示参数错误或必需项无法完成。配置检查失败时停止后续联网。

先按检查名定位角色，再看原因码。以下为常见情况。

| 检查名 | 处理方式 |
| --- | --- |
| `gateway.file`、`worker.file`、`smoke.file` | `CONFIG_UNREADABLE` 时确认工作目录、对应的本机普通文件和读取权限。不要切换到其他环境文件 |
| `gateway.config`、`worker.config` | 按原进程的完整规则解析。结合 `gateway.webhook`、`gateway.ports`、`gateway.origin`、`gateway.proxy`、`worker.identity`、`worker.repository`、`worker.queues` 定位字段组。其他分组通过时还要看同一角色是否混入不完整的可选能力配置 |
| 各角色的 `workspace`、`databaseTarget`、`redisTarget` | 核对授权工作区、主机、端口、库名、schema 和 Redis DB。仅连接身份不同不代表目标库不同。若 shell 继承值覆盖了角色文件，先恢复干净启动环境 |
| 各角色的 `database` | `SCHEMA_MISSING` 时核对目标、表列可见性和已有迁移。遇到 `READ_DENIED`、`REPOSITORY_DISABLED` 或 `MEMBER_UNAVAILABLE` 时交由有权操作者确认。不要借诊断添加身份或映射 |
| `gateway.health`、`ingress.health`、`public.health` | `INGRESS_MARKER` 表示专用标记与所测端口不符。先确认本机两端口，再核对已授权隧道的转发目标 |
| `actions.variable` | `VARIABLE_MISSING` 或 `VARIABLE_MISMATCH` 需核对同名 Variable。权限不足、超时或无法区分缺失与无权限时记录 BLOCKED |

`workerConsumption=UNVERIFIED` 表示没有消费证据，须观察同一 Job 的 Attempt 与 Execution。`pilotAdmission=disabled` 可以完成通信检查，但不能接收新试点问答。`enabled` 只反映本次配置。自检不会调用模型、派发 Actions、访问飞书 API、启动长连接、写入队列或修改配置。

## 三、合成验收与重启复验

### G01–G03 首次真实闭环

在完成 L0 且获准的 L1 窗口，按上文先完成 G01。只在本机启用可选的合成诊断，保留允许的元数据。授权工作区使用新编号只提交一次。

```sh
reference="runner-$(openssl rand -hex 4)"
DEEPAUTO_ENV_FILE=.env.smoke.local bun --no-env-file scripts/codex-runner-smoke.ts submit "$reference"
DEEPAUTO_ENV_FILE=.env.smoke.local bun --no-env-file scripts/codex-runner-smoke.ts lookup "$reference"
```

新提交应返回新 Job。若编号已存在或状态意外，先查原因，不能再提交一笔。仅用原编号做只读 lookup，前一分钟可每 5–10 秒一次，之后按进展降频。执行 ID 来自该次查询，不猜测、不手填数据库。

```sh
executionId="<本次 lookup 返回的 executionId>"
DEEPAUTO_ENV_FILE=.env.smoke.local bun --no-env-file scripts/codex-runner-smoke.ts status "$executionId"
```

- G02 对准同一执行 ID 和精确标题，核对仓库、工作流、workflow SHA、事件、分支、托管 Runner、Run ID 和首次尝试。领取前 `githubRunId=null` 可能正常。不要按时间认领相似 Run。
- `smoke_proxy_response` 仅记录经过验证的执行 ID、上游数字状态、`streamRequested`、`isEventStream` 和耗时。两个布尔值为真且状态成功能证明收到流式响应头。首段能否在上游结束前到达由 B05 的双段用例判定。不要开启流量检查器或保存响应正文。
- G03 用已授权的独立只读数据库会话，按工作区、仓库 ID、合成来源、编号、能力和执行 ID 过滤。沿 Invocation → Job → 当前 JobAttempt → Execution → ExecutionCallbackClaim 核对唯一记录。Run 与首次尝试匹配，三层均 COMPLETED，回调已消费，完成时间存在，`retryable=false`，失败分类为空，Attempt、业务入队和会话释放各一次。回答必须严格等于 `42 | <本次编号>`，只留匹配布尔值。单有已消费 claim、远端绿色或一次健康响应都不足以确认成功。
- 只在授权内部报告保留必要的合成关联 ID。记录检查编号、时间与时区、命令名、状态、计数和匹配布尔值，不复制 CLI 原始输出。到观察窗口结束仍未完成时报告实际状态，不能补派。

### G04 固定域名跨重启

L2 获准后按第四节排空并停止应用与隧道，保留原卷、固定域名和同名仓库 Variable。恢复后先只读查询旧任务，确认唯一记录未变。复做 G01，用新编号再做 G02–G03。两次执行 ID 和 Run 应各自独立。只有临时域名或只获准一次派发时，G04 记 BLOCKED。

临时随机域名只在确认归属的授权短窗口使用。结束前停止新任务并排空，由配置责任人恢复或撤销临时入口配置，再交还域名。失去控制的旧地址不得继续收到凭据。一次成功只记「临时连通」。

### H01–H03 飞书单独记录

H01 需要明确飞书测试授权。由指定活跃成员在授权群内 @ 机器人一次，提出仅凭本条文字即可回答的项目技术问题。若已配置问句清单，去掉前导 @ 及分隔空白后的文本须与清单逐字匹配。核对首次分诊、唯一 Job 和 Run、原消息的表情、单卡更新、一次最终回复。快速完成可由已排队直接到终态。数据库须有三层完成、已消费 claim、非空答案和 `finalReply=SENT` 及回复 ID。还需获准观察原群原会话确实收到一次正确回复。

私聊 H02 和同线程两条独立问题 H03 分别获得授权后再执行。后者核对两个执行独立，第二条在第一条释放后再开始。若第二条已作为运行中补充纳入原任务，不能据此判定独立问题串行通过。若未实际观察到排队，明确记录。测试只保存案例代号、计数和布尔值。未获授权不发消息，H01 单列 BLOCKED。

## 四、正常停机、切换域名与回滚

1. 停止新合成提交，协调共用域名的问答与办公试点暂停新消息。关闭问答开关只影响新准入。若改开关需要重启 Gateway，先在维护窗口停止发消息，保留在途请求。
2. 保持原域名、隧道、Gateway、Worker、Redis 和数据库运行。在原工作区只读核对未发布的入队事件、QUEUED/RUNNING 任务、在途执行、回调、待交付卡片与回复、控制队列和释放事件。等任务结算、释放完成，将 UNKNOWN 逐项登记。不能清队列、删锁或改库来排空。
3. 无在途请求后先停 Worker，再停隧道和 Gateway。原生进程使用 SIGINT 或 SIGTERM。需要停专用基础设施时只停所属项目并保留卷。恢复按依赖 → Gateway → 原隧道 → 自检 → Worker 的顺序进行。
4. 切换前确认旧域名仍受控且无遗留调用者。由有权操作者同步处理选定能力的本机配置和同名仓库 Variable。飞书问答与办公一起评估。旧地址仍归用户控制时才可回退。地址失效且不能回滚时维持停派、登记受影响任务，不向失去控制的地址发送探测请求或敏感信息。
5. 代码回滚使用已授权的上一版构建和配套配置。先停隧道再移除 `DEEPAUTO_ACTIONS_INGRESS_PORT`，关闭 `DEEPAUTO_ACTIONS_TRACE_ENABLED`，保留数据库、原卷和已结算任务。新监听关闭时仅恢复原有本机服务，维持新回连停派。重新启用须再次核对受限入口、域名与配置。涉及 Git 交付仍走 PR 流程。

## 五、断网、合盖和进程崩溃

运行窗口让 Mac 保持供电、联网和清醒。可复用已有受管启动方式。不静默修改休眠策略、安装常驻服务或添加定时重派。关机期间没有本机处理能力，尚未持久化的事件能否补投由平台决定。公网不可用时本机飞书长连接仍可能收消息，本阶段没有自动全局停派开关。

意外中断后先确认本机时钟、专用实例和卷、域名所有权及是否已有重复进程。恢复原数据库、Redis、Gateway、隧道和 Worker，核对飞书领导租约。查询原记录并等待现有扫描。若持久化数据已经丢失，另行处理数据恢复。不得补发原问题、直接转给 Worker 回答或人工 Re-run。

| 原记录所处阶段 | 处理与判据 |
| --- | --- |
| 仅有 Job 和未发布的入队 Outbox | 恢复队列和 Worker。按同一会话先进先出。尚无 Execution 时没有 T0 |
| T0 后至 B 前 | T0 为 Worker 调用 `startQueuedJobExecution` 时刻。B 为记录中的 `bootstrapExpiresAt`，当前为 T0 加 5 分钟。派发超时或响应丢失时保留原执行，只允许一次领取。飞书已知 400、401、403、404、422 拒绝按原规则失败 |
| 到 B 仍未领取 | `reconcileExpiredExecutionBootstraps` 失效领取、消费回调 claim 并写释放事件。Execution 为 TIMED_OUT，Attempt、Job 为 FAILED |
| 已绑定且回调在 C 前到达 | 按同一 Run、首次尝试和 Attempt 原子结算。成功时三层 COMPLETED。即使确认丢失，迟到结果也不能覆盖 |
| 已绑定但到 C 没有回调 | C 为 `ExecutionCallbackClaim.expiresAt`，当前为 T0 加 17 分钟，含领取 5 分钟、策略 10 分钟和交付宽限 2 分钟。仅查询原 Run 首次尝试。成功且无受理回调为 FAILED / CALLBACK_REJECTED，远端失败为 FAILED，确认取消三层 CANCELLED，确认超时为 TIMED_OUT / FAILED / FAILED |
| 到 D 仍无法取得可信终态 | D 为 C 加 5 分钟，当前约 T0 加 22 分钟。`settleOverdueCodexQuestionExecutions` 在后续首个成功扫描独立结算，包括旧查询挂起。Execution 为 TIMED_OUT、分类 TIMEOUT，Attempt 和 Job 为 FAILED，消费 claim 并释放。只能说明本地停止等待，不能声称已取消远端 |
| Redis 暂时不可写或租约丢失 | 使用原控制 Outbox 按 Execution 所有权释放。不能覆盖新所有者。核对实际下一条能取得合法占用，单独的发布时间无法证明释放 |
| 飞书已落库，发送结果不明 | 分别核对表情、卡片及最终回复。PENDING 由原处理器正常领取，SENT 不重复，UNKNOWN 先查证。不能重问模型或盲目重发 |

真实运行按数据库持久化截止时间处理，跨休眠不重置。离线时不承诺准时扫描。两种问答终态均保留 `retryable=false`。GitHub 工作流 10 分钟、CLI 7 分钟、模型会话 10 分钟、Redis 租约和回调截止各有起点。策略变化时按实际记录与常量重算。工作流明确上报 `FAILED + EXECUTE_CLI` 时按普通执行失败处理。

## 六、故障定位与独立复验

| 观察 | 先看什么 | 禁止操作 |
| --- | --- | --- |
| 本机健康正常，公网缺标记 | 隧道目标端口、域名控制权、证书、缓存、登录中间页 | 将整个 Gateway 公开 |
| 自检配置失败 | 按角色查端口、上游配置、身份、数据库 schema、Redis DB、队列及 shell 覆盖项 | 打印环境、连接串或读取其他配置文件补位 |
| 自检变量 BLOCKED | 核实本机 gh 客户端及现有只读授权，由获准操作者单独核对 | 列举 Secrets、扩大权限或写入 Variable |
| 仅有 Job | Worker、专用队列、Outbox、仓库授权和会话队首 | 换编号反复派发 |
| 有 Execution，暂无 Run ID | 区分排队、派发未知、未领取，按执行 ID 与精确工作流标题核对 | 按时间猜测归属、手工绑定或取消任意 Run |
| 已绑定，模型未成功 | 会话 origin、SSE、会话时限和固定错误阶段 INSTALL_CLI、MODEL_SESSION、EXECUTE_CLI、VALIDATE_ANSWER | 打开流量检查或保存会话文件 |
| 远端绿色，数据库未完成 | 回调截止、claim、工作区、Attempt 与三层终态 | 手改为成功 |
| 已超过 D 仍在运行 | 数据库与 Worker 是否已恢复，是否有成功扫描周期，查原绑定及取消意图 | 重置截止时间、直接改库或删锁 |
| 数据库已完成，飞书未收到 | Worker 回执启用条件、成员及原会话、卡片和最终发送状态 | 将 UNKNOWN 当成未发送直接补发 |

### 待执行清单

每次复验从 **NOT RUN** 开始，结果写入本次独立记录。在无真实环境文件和业务继承变量的授权隔离副本执行。不得在日常工作区或真实合成实例套用测试命令。先确认测试端口空闲、项目名独占、数据库为空白、`NODE_ENV=test`，并由既有集成脚本检查目标。若保护逻辑拒绝，停止该项，不绕过。

```sh
bun install --frozen-lockfile
bun run verify:targets
bun run verify:capabilities
bun run check:workflow-boundary
bun run lint
bun run typecheck
bun run build
bun run test:unit
export COMPOSE_PROJECT_NAME="deepauto-p1-$(openssl rand -hex 4)"
bun run infra:test:up
bun run test:integration
docker compose -p "$COMPOSE_PROJECT_NAME" -f compose.test.yaml stop
```

集成脚本会构建、生成 Prisma 客户端并对测试库应用迁移。若继承了数据库或 Redis 变量，会优先使用继承值。按授权仅停止测试自有资源，避免使用带删除卷参数的 `infra:test:down`。

| 待复验编号 | 主要用例文件及观察项 |
| --- | --- |
| A01–A06 | `apps/gateway/tests/unit/gateway-bootstrap.test.ts`、`scripts/actions-doctor.test.ts`，另查两份 Compose 的回环发布和专用实例归属 |
| B01–B07 | `apps/gateway/tests/unit/actions-ingress.test.ts`、`app.test.ts`，双监听、错误回收、路径、首段流和取消 |
| C01–C08 | `scripts/actions-doctor.test.ts`、Gateway 配置及代理用例，检查访问范围、超时、脱敏、退出码 |
| D01–D08 | `packages/github/tests/unit/{actions-oidc,execution-proxy-token}.test.ts`、Gateway 代理测试、`tests/integration/{persistence,local-actions-recovery}.test.ts`，身份与一次性领取回调 |
| E01–E08 | `apps/worker/tests/unit/{worker-bootstrap,github-actions-execution-reconciler}.test.ts`、`packages/github/tests/unit/actions.test.ts`、`packages/runner-manager/tests/unit/github-actions-executor.test.ts`、`tests/integration/{worker,local-actions-recovery}.test.ts`，检查 B、C、D 边界、重启和释放 |
| F01–F07 | `apps/gateway/tests/unit/lark-ingress.test.ts`、`apps/worker/tests/unit/lark-chat-runtime.test.ts`、既有办公测试与新增恢复测试，检查首收、FIFO、单次交付和权限 |
| G01–G04、H01–H03 | 分级授权后按第三节及独立测试验收方案逐次记录。不能用本地模拟替代真实结果 |

可在已构建隔离副本单独定位 `bun test ./scripts/actions-doctor.test.ts`、`bun test ./apps/gateway/tests/unit/actions-ingress.test.ts`、`bun test ./apps/gateway/tests/unit/app.test.ts`。持久化用例统一由受保护的集成脚本运行。基础检查和 A 至 F 通过后才进入真实验证。出现授权、重复执行、泄露或覆盖终态问题即停止相关外部动作，按编号提供脱敏证据。

### 独立复验记录

记录待测本机分支、完整 HEAD 和未提交文件范围。新文件必须包含在测试副本中。真实 Runner 的工作流 SHA 另列。每个用例独立写明时间与时区、命令名称、退出码、状态、计数、布尔断言及阻塞原因。基础命令另记工具版本、缓存情况与通过、失败、跳过数量。

| 级别 | 复验时需留存的最小证据 |
| --- | --- |
| L0 | 入口过滤后的调用次数、首段到达与上游关闭顺序、取消是否传递、B/C/D 前后状态、领取与回调成功次数、原占用释放及下一任务取得占用、回执次数 |
| L1 | 同一合成编号和执行 ID 关联的精确 Run、模型流式响应头、回答匹配布尔值、唯一 Attempt、回调消费和三层终态。内部关联信息仅限授权报告 |
| L2 | 重启前后固定域名及 Variable 一致，旧记录不变，新编号产生独立执行并再次满足 L1 |
| L3 | 分别按 H01、H02、H03 记录案例代号，核对首次路由、身份与会话匹配、卡片和回复次数、实际送达及同线程顺序。不得留存消息或回答原文 |

尚未执行时写 NOT RUN，缺少授权或环境时写 BLOCKED 并说明缺项。只有操作记录和断言结果齐全才填写 PASS。真实通信、固定入口复验和飞书试点分开下结论。
