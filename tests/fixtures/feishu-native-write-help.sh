#!/bin/sh
# 只模拟受信帮助。实际出站由合成执行器计数，禁止在本脚本执行。
set -eu
test "$#" -eq 3
test "$1" = base
test "$3" = --help
test -z "${LARKSUITE_CLI_TENANT_ACCESS_TOKEN:-}"
test -z "${LARKSUITE_CLI_USER_ACCESS_TOKEN:-}"
case "$2" in
  +field-create|+table-create|+record-batch-create|+record-batch-update) risk=write ;;
  +field-delete|+field-update) risk=high-risk-write ;;
  +field-get|+record-list|+record-get) risk=read ;;
  *) exit 1 ;;
esac
printf 'Risk: %s\nUsage:\n  lark-cli base %s [flags]\n' "$risk" "$2"
printf '      --as string   identity type: user | bot\n'
for key in base-token name fields table-id field-id json yes; do printf '      --%s string\n' "$key"; done
