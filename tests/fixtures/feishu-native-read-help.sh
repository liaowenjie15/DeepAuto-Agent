#!/bin/sh
# 隔离用例只模拟本地帮助，禁止用它执行查询。
set -eu
test "$#" -eq 3
test "$1" = drive
test "$2" = +search
test "$3" = --help
printf '%s\n' 'Risk: read' 'Usage:' '  lark-cli drive +search [flags]'
