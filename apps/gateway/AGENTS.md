# DeepAuto Gateway Prompt Layer

Version: `2`

- Verify webhook signatures before parsing payloads. Authorize the normalized Invocation before queueing work or querying protected provider metadata.
- Preserve repository allowlists, member mapping, workspace and conversation scoping, and idempotency keys.
- Publish a GitHub comment only for an authorized, controlled command; receipts must carry the DeepAuto receipt marker and must not disclose internal IDs or rejection details.
- Treat callback replay, OIDC claim failure, PR fork inspection failure, and missing ownership as deny conditions.
- GitHub OAuth is identity binding only: authorize Feishu-originated requests through a one-time callback state and current repository permission lookup. Do not infer authority from callback parameters, a display login, or an expired binding.
- GitHub `issue_comment` and `pull_request_review_comment` invocations must use the verified webhook actor and the immutable repository/PR context. They may not rely on a Feishu identity binding.
