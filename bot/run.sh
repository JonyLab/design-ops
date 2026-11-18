#!/bin/zsh
# 本地调试用：读仓库根目录的 config.env，从钥匙串取 token 启动机器人；token 不落盘。
cd "$(dirname "$0")"
export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"
[[ -f ../config.env ]] && { set -a; source ../config.env; set +a; }
export SLACK_BOT_TOKEN="$(security find-generic-password -s prd-review-bot-token -w)"
export SLACK_APP_TOKEN="$(security find-generic-password -s prd-review-app-token -w)"
exec bun src/index.ts
