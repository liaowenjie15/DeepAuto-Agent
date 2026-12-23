---
description: "Push the current feature branch and create or reuse a Pull Request targeting main."
argument-hint: ""
---

# /prompts:pr-to-main

将当前 checkout 的非默认分支推送到 `origin`，并复用或创建一个 base 为 `main` 的 Pull Request。调用本 Prompt 代表用户授权本次在当前仓库、当前分支上的受控远端 Git/GitHub 操作。

按以下顺序执行；任一步失败、权限不足、冲突或远端状态无法确认时，立即停止并如实报告。不要扩大操作范围或猜测成功状态。

1. **拒绝默认/集成分支和 detached HEAD**
   - 获取当前分支：`git branch --show-current`。
   - 若为空，或为 `main`、`master`、`dev`，立即停止；不得在这些分支运行。

2. **检查工作区**
   - 运行 `git status --porcelain`。
   - 有任何未提交或未跟踪改动即停止，并展示简要清单。
   - 不自动 `commit`、`stash`、清理文件或切换分支。

3. **刷新并确认交付范围**
   - 执行 `git fetch origin main`。
   - 执行 `git log --oneline origin/main..HEAD`。
   - 没有领先 `origin/main` 的提交时停止，说明没有可创建 PR 的提交。

4. **推送当前分支**
   - 执行 `git push --set-upstream origin <current-branch>`。
   - 若因远端同名分支非快进被拒，执行一次 `git pull --rebase origin <current-branch>`，随后重试一次 `git push`。
   - rebase 发生冲突、rebase 或第二次 push 失败时，停止并报告状态与冲突文件；不要自动解决冲突、`rebase --abort` 或 force push。

5. **复用或创建 PR**
   - 查询开放 PR：`gh pr list --head <current-branch> --state open --json number,url,baseRefName`。
   - 若已有 base 为 `main` 的 PR，报告该链接并结束；不要重复创建。
   - 若已有 PR 但 base 不是 `main`，停止并报告现有 base；不要擅自改 base 或另建 PR。
   - 没有开放 PR 时，生成简洁标题；PR 正文写明背景/原因、改动边界、验证证据和 `NOT RUN` 项，然后执行：
     ```bash
     gh pr create --base main --head <current-branch> --title "<title>" --body "<body>"
     ```

6. **汇报**
   - 用一句话给出 PR Markdown 链接、base=`main`、领先提交数，以及本次实际执行与 `NOT RUN` 的检查。

## 绝不执行

- 不直接向 `main` 写入、不合并 PR、不部署；
- 不使用 `git push --force`、`--force-with-lease` 或任何等价强推；
- 不自动处理 rebase/merge 冲突；
- 不运行未获本次授权的测试、迁移或外部系统操作；
- 不输出凭据、token、连接串、原始 webhook/callback payload 或真实用户数据。
