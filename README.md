# DeepAuto Agent

面向团队多用户的 AI Agent 平台：用户可从飞书消息或 GitHub 评论发起任务，平台将请求统一为 `Invocation`，并沿身份校验、授权、审计、队列与隔离执行链路处理问答、办公、仓库分析和代码任务。

架构边界与业务术语见[统一 Agent 平台架构](docs/03-unified-agent-architecture.md)；执行模型见[统一 Agent 执行基础](docs/23-unified-agent-execution.md)；本机运行和受控回连见[本机 Gateway 与 GitHub Actions 回连](docs/22-local-actions-gateway.md)。

## Tech Stack

| Layer | Technologies |
| --- | --- |
| **Runtime** | Bun 1.4.2、Node.js 22.23.3、TypeScript |
| **Gateway** | Hono、飞书 Node SDK、GitHub Webhook / App 边界校验 |
| **Worker** | BullMQ、ioredis、Vercel AI SDK、受控任务编排与回执 |
| **Data** | PostgreSQL 16 + pgvector、Redis 7、Prisma 7 |
| **Sandbox** | Docker、隔离 Runner / Worktree 生命周期管理 |
| **Tooling** | Turborepo、Biome、Docker Compose |

## Project Structure

```text
apps/
  gateway/            → 飞书长连接、GitHub Webhook、快速 ACK 与请求标准化
  worker/             → Dispatcher、队列消费、模型与工具编排、任务回执

packages/
  agent-core/         → 模型路由、工具策略、确认与执行状态机
  contracts/          → Invocation、Job、审计与 Provider 的共享类型和 schema
  db/                 → Prisma schema、迁移、数据库 client 与持久化服务
  github/             → GitHub App、Webhook、OIDC 与仓库 / Pull Request Provider
  lark/               → 飞书 SDK 与 Docs、Base、Calendar、Task Provider
  runner-manager/     → 隔离 Worktree / Docker Runner 的受控创建、执行与回收

scripts/              → 目标、能力注册表、工作流边界与本地辅助校验
docs/                 → 架构决策、开发基线、运行与验收说明
```

## Getting Started

需要 Docker Desktop、Bun 1.4.2 与 Node.js 22.23.3。版本和安装规则见[开发工具链基线](docs/04-development-toolchain-baseline.md)。

```bash
bun install                                             # 按 bun.lock 安装 workspace 依赖
cp .env.example .env.local                              # 创建本机配置；不要提交实际值
bun run infra:up                                        # 启动 PostgreSQL + Redis
bun run db:generate                                     # 生成 Prisma client
bun run --cwd packages/db migrate:deploy                # 对已获准的本地数据库执行迁移
```

Gateway 与 Worker 使用独立 Compose profile；仅在已完成相应本机配置且操作获准时按需启动：

```bash
bun run gateway:up                                      # 构建并启动 Gateway 容器
bun run worker:up                                       # 构建并启动 Worker 容器
```

停止本机依赖或容器：

```bash
bun run gateway:down
bun run worker:down
bun run infra:down
```

`.env.local` 仅供本机使用；真实凭据、连接串、用户数据和原始 Webhook 内容不得提交、打印或复制到文档与报告中。

## Commands

```bash
bun run build                                           # 构建全部 workspace，并校验目标与能力注册表
bun run lint                                            # 运行 Biome 与 workspace lint
bun run lint:fix                                        # 自动格式化与 lint 修复
bun run typecheck                                       # 生成 Prisma client 后进行类型检查
bun run review:plan -- <base-ref>                       # 生成变更审查计划
bun run db:generate                                     # 生成 Prisma client
bun run infra:up                                        # 启动 PostgreSQL + Redis
bun run infra:down                                      # 停止本机基础设施
```

测试与验收默认遵循项目授权边界；不要因为 README 中存在脚本而自行启动测试、真实飞书 / GitHub 交互、外发消息或生产操作。当前获准范围和受保护入口以[项目配置与测试规则](docs/08-codex-project-configuration-plan.md)为准。

## Safety Boundaries

- 飞书与 GitHub 只是任务入口；所有请求都必须经过统一的身份、工作区、权限、幂等与审计链路。
- 未知调用者、资源归属、能力或授权范围一律拒绝，不能由模型推测放行。
- 默认不执行高风险外部副作用：不自动合并 Pull Request、不部署生产、不修改权限，也不扩大调用者给出的内部标识范围。
- 代码交付走 Pull Request；不得直接写入默认分支、合并 PR 或发布生产。
