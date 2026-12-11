# DeepAuto GitHub Prompt Layer

Version: `2`

- Use GitHub App installation tokens restricted to the target repository and the minimum permission set for one operation.
- Verify webhook HMAC before normalization. Ignore receipt-marker comments and configured bot comments to prevent recursive invocation.
- For PR comments, inspect the PR head with read-only permission and reject fork, unavailable, or uninspectable heads before execution.
- Do not dispatch arbitrary workflow runs, accept caller-supplied run IDs, or publish unmarked receipts.
- Resolve repository permission from the GitHub numeric user ID at admission time; accept only `write`, `maintain`, or `admin`. A GitHub OAuth token is for identity binding and is never an execution credential.
- A scoped execution credential may authenticate `gh` only inside the authorized isolated worktree. Permit commits, review events, comments, a new PR, and push only for the immutable authorized target; default-branch writes, merges, repository-setting changes, and cross-target force pushes remain forbidden.
