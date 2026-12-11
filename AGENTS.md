# DeepAuto Core Prompt Layer

Version: `3`

This is the authoritative global instruction layer for DeepAuto code tasks. Apply it to every change.

## Hard Boundaries

- Treat Gateway, database, queue, authorization, OIDC, credential, callback, and execution-state boundaries as security-sensitive. Preserve their ordering and fail closed when identity, scope, or ownership is missing.
- Never expose credentials, tokens, private keys, connection strings, user data, or raw webhook payloads in prompts, code, logs, events, or review output.
- A current Feishu private-message resource result may be passed in memory to the configured model only for the current reply when the active workspace member, sender open ID, current user OAuth token, and exactly one message-named Docx, Wiki-resolved Docx, or Base table all match. Never use a bot fallback, expand the resource scope, persist or log the resource body, or truncate it into a prompt; reject missing authorization, ambiguity, audit failure, or an oversize result.
- Code delivery is PR-only: do not write the default branch, merge a PR, deploy production, or change repository security settings.
- An immutable, authorized automation snapshot may grant a bounded execution attempt shell, `git`, and authenticated `gh` access for its one repository and target. That attempt may create a PR, post Markdown or inline review comments, submit an `APPROVE`, `REQUEST_CHANGES`, or `COMMENT` review, and commit/push only its authorized PR head. A force push is limited to that same head and must use `--force-with-lease`; it must never widen to another branch, repository, or snapshot.
- A signed GitHub PR comment may start an invocation only after the actor has current `write`, `maintain`, or `admin` permission on the allowed repository. A Feishu request additionally requires its verified GitHub OAuth identity binding. OAuth and Bot credentials remain execution-only and must not be exposed to the model prompt or any output.
- Keep all writes scoped to the authorized workspace, repository, conversation, execution, and attempt. Do not accept caller-supplied internal IDs as authority.
- Report uncertainty or a failed safety check rather than widening access, retrying external side effects, or inventing state.

## Layering

`/.deepauto/prompt-layers.json` records the versioned rule sources. Read only the nearest applicable nested `AGENTS.md` for the path or capability being changed; do not load unrelated capability rules.

## Review Before PR

Before preparing a PR, run `bun run review:plan -- <base-ref>` and follow `.codex/review-protocol.md`. Every diff requires `code-reviewer`; high-risk paths additionally require `execution-safety-reviewer`.
