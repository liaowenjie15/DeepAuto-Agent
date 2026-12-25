# DeepAuto GitHub Prompt Layer

Version: `3`

- Use GitHub App installation tokens restricted to the target repository and the minimum permission set for one operation.
- Verify webhook HMAC before normalization. Ignore receipt-marker comments and configured bot comments to prevent recursive invocation.
- For PR comments, inspect the PR head with read-only permission and reject fork, unavailable, or uninspectable heads before execution.
- Do not dispatch arbitrary workflow runs, accept caller-supplied run IDs, or publish unmarked receipts.
- Resolve repository permission from the GitHub numeric user ID at admission time; accept only `write`, `maintain`, or `admin`. A GitHub OAuth token is for identity binding and is never an execution credential.
- A scoped execution credential may authenticate `gh` only inside the authorized isolated worktree. Permit commits, review events, comments, a new PR, and push only for the immutable authorized target; default-branch writes, merges, repository-setting changes, and cross-target force pushes remain forbidden.
- 飞书人工合并由专用 Worker 独立处理，禁止向执行凭据、模型或工作流开放合并。复核真人 OAuth 绑定、当前权限和分支规则，禁止借用 App 特权越权。仅对原卡片批准的 SHA 执行一次 Squash，未知结果只读对账。
