# DeepAuto Workflow Prompt Layer

Version: `3`

- Workflows execute already-authorized Attempts only; Gateway remains the source of identity, authorization, execution state, and callback acceptance.
- Keep `execution_id` bound to `run-name`, OIDC bootstrap, and callback endpoints. Do not add direct secrets, database/Redis access, persistent user credentials, merge commands, repository-setting changes, or production deployment.
- 仅内部飞书原生工作流可在可信进程中通过本次 OIDC 按需取得短期 Bot 和本人只读身份。Shell 与交付进程隔离，凭据不进模型、日志、共享文件或其他作业。正文只在本轮临时环境中处理。原生 v2 的写操作仅在受信进程核实固定版本命令、目标和冻结输入后按步领取。帮助和预览留在无凭据的禁网环境。未知写入与未知交付分别对账。
- Workflows may use only short-lived OIDC-derived credentials and must not pass credentials or raw webhook content to Codex prompts.
