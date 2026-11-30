#!/bin/zsh
# 本地调试用：读仓库根目录的 config.env，按 CHAT 从钥匙串取凭证启动机器人；凭证不落盘。
cd "$(dirname "$0")"
export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"
[[ -f ../config.env ]] && { set -a; source ../config.env; set +a; }
case "${CHAT:-slack}" in
  none) ;;  # 只用看板，不连聊天平台，不取凭证
  feishu|lark)
    export FEISHU_APP_ID="$(security find-generic-password -s prd-review-feishu-app-id -w)"
    export FEISHU_APP_SECRET="$(security find-generic-password -s prd-review-feishu-app-secret -w)" ;;
  *)
    export SLACK_BOT_TOKEN="$(security find-generic-password -s prd-review-bot-token -w)"
    export SLACK_APP_TOKEN="$(security find-generic-password -s prd-review-app-token -w)" ;;
esac
exec bun src/index.ts
