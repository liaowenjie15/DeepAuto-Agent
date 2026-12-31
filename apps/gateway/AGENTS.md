# DeepAuto Gateway Prompt Layer

Version: `4`

Gateway 负责接收外部事件、验证其真实性并将其规范化为受控的 `Invocation`。它不是执行器，也不得让未经验证的输入绕过身份、工作区、授权、审计与幂等链路。

## 准入顺序与作用域

- 必须在解析或使用 webhook 载荷前验证签名；仅在已规范化的 `Invocation` 获得授权后，才可入队或查询受保护的 Provider 元数据。
- 保持仓库 allowlist、成员映射、工作区与会话作用域及幂等键；调用方声称的内部 ID、回调参数或显示名都不是授权事实。
- 回调重放、OIDC claim 校验失败、PR fork 无法检查以及 ownership 缺失均为拒绝条件；无法证明合法性时 fail closed，不靠猜测补全上下文。

- 原生 v2 普通消息保留原文交给分诊。只按真实工作流身份和入站快照核验动作，原卡决策与执行领取分别复核，模型参数不能作为授权。

## GitHub 身份与回执边界

- GitHub OAuth 仅用于身份绑定。飞书来源的请求必须经一次性 callback state 与当前仓库权限查询授权，不得从 callback 参数、显示登录名或过期绑定推断权限。
- `issue_comment` 与 `pull_request_review_comment` 必须使用已验证的 webhook actor 和不可变的仓库、PR 上下文，不能依赖飞书身份绑定。
- 仅对已授权且受控的命令发布 GitHub 回执；回执必须带 DeepAuto receipt marker，且不得暴露内部 ID 或拒绝细节。

## 变更与报告

修改入站、授权或回调链路前，追溯 Provider 契约、下游消费者与既有测试；不得将“事件已接收”表述为已执行或已完成。仅运行当前会话明确授权的验证，其余写为 `NOT RUN`。
