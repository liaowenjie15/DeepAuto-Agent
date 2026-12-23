---
paths:
  - "packages/github/**"
  - "packages/runner-manager/**"
  - "apps/gateway/**"
  - ".github/**"
  - ".codex/prompts/**"
---

# GitHub 自动化与 Runner 边界规则

## 入口与授权顺序

GitHub webhook、PR 评论、OAuth 回调和飞书发起的代码任务都属于安全敏感入口。处理顺序必须保持为：验证事件真实性与规范化上下文，验证身份/绑定与仓库权限，验证 workspace、仓库、PR/head 和执行范围，持久化授权与审计事实，最后才进入队列或执行。

- 必须验证 webhook 签名后再解析或使用载荷；对回执标记和配置机器人评论保持递归防护。
- GitHub PR 评论入口应以 webhook 中已验证的 actor 和不可变的 repository/PR 上下文为准，不能依赖飞书绑定或调用方字段。
- 飞书发起的 GitHub 任务需要经验证的 GitHub OAuth 身份绑定与当前仓库权限复查；显示名、回调参数、过期绑定或调用方给出的内部 ID 都不是授权依据。
- 只接受允许仓库中的 `write`、`maintain` 或 `admin` 权限；PR head 为 fork、不可用或无法只读检查时应拒绝执行。

## 凭据与隔离执行

- OAuth token 只用于身份绑定，不得作为执行凭据；GitHub App、OIDC 或受控执行凭据必须保持最小权限和最小仓库范围。
- 凭据、token、私钥、原始 webhook/callback 和未脱敏用户数据不得进入模型 Prompt、日志、评论、审查输出或文档。
- `runner-manager` 只控制由当前 Execution 派生、名称可验证的受控运行；它不替代 Gateway 授权或数据库策略。
- Shell、`git` 与认证后的 `gh` 只能在当前 immutable authorized automation snapshot 指定的隔离 worktree、仓库、目标和执行尝试内使用。

## Git 与 GitHub 副作用

- 代码交付仅通过 PR：禁止写默认分支、自动合并、生产部署、仓库安全设置变更或扩大到其他仓库/分支/执行快照。
- 允许的提交、push、评论、review 与新 PR 创建必须仅作用于当前授权的 PR head 或新建 head。force push 只允许同一 head，且必须使用 `--force-with-lease`。
- 不得接受调用方提供的 workflow run ID、Execution ID 或 Runner 标识作为可写授权；外部回执、评论、PR 创建与更新必须保持幂等，避免重复副作用。
- 远端 API 接收请求不代表外部动作已完成。取消、执行结果和 PR 状态应从可信查询/持久化终态确认。

## 交付与验证

只执行用户明确授权的本地或远端操作。报告真实执行的命令、仓库/分支范围和结果；未执行的 push、PR 创建、远端查询或自动化检查写为 `NOT RUN`。
