#!/bin/zsh
# 把 bot 部署到 ~/Library 下运行（launchd 后台进程默认读不了 ~/Documents），并重载常驻服务。
set -e
SRC="$(cd "$(dirname "$0")/../bot" && pwd)"
DST="$HOME/Library/Application Support/prd-review-bot"
PLIST="$HOME/Library/LaunchAgents/local.design-ops.prd-review-bot.plist"
# 先检查：类型、看板页面脚本能不能解析（tsc 查不到模板字符串里的前端脚本），不过就不部署
(cd "$SRC" && bunx tsc --noEmit && bun sim/check-board.ts)
mkdir -p "$DST" "$HOME/Library/Logs"
rsync -a --delete --exclude logs "$SRC/" "$DST/"
# 配置（邮箱、仓库路径、Meegle 链接模板）一起拷过去：launchd 起的进程读不了 ~/Documents
CFG="$SRC/../config.env"
[[ -f $CFG ]] || { echo "缺少 config.env：先 cp config.example.env config.env 并填好" >&2; exit 1; }
cp "$CFG" "$DST/config.env"
# Tog 答问要读设计系统规范，机器人读不了 ~/Documents，部署时拷一份过去（规范改了要重新部署才跟上）
DS_SKILL_DIR="$(set -a; source "$CFG"; echo "${DS_SKILL_DIR:-}")"
DS_DST="$HOME/Library/Application Support/prd-review-bot-ds"
if [[ -n $DS_SKILL_DIR && -d $DS_SKILL_DIR ]]; then
  mkdir -p "$DS_DST"
  rsync -a --delete "$DS_SKILL_DIR/" "$DS_DST/"
fi
cat > "$DST/run.sh" <<RUN
#!/bin/zsh
export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:\$PATH"
set -a; source "$DST/config.env"; set +a
export PRD_REVIEW_DIR="$HOME/Library/Application Support/prd-review-shadow"
[[ -d "$DS_DST" ]] && export DESIGN_SYSTEM_DIR="$DS_DST"
case "\${CHAT:-slack}" in
  none) ;;  # 只用看板，不连聊天平台，不取凭证
  feishu|lark)
    export FEISHU_APP_ID="\$(security find-generic-password -s prd-review-feishu-app-id -w)"
    export FEISHU_APP_SECRET="\$(security find-generic-password -s prd-review-feishu-app-secret -w)" ;;
  *)
    export SLACK_BOT_TOKEN="\$(security find-generic-password -s prd-review-bot-token -w)"
    export SLACK_APP_TOKEN="\$(security find-generic-password -s prd-review-app-token -w)" ;;
esac
cd "$DST"
exec bun src/index.ts
RUN
chmod +x "$DST/run.sh"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.design-ops.prd-review-bot</string>
  <key>ProgramArguments</key><array><string>$DST/run.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/prd-review-bot.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/prd-review-bot.log</string>
</dict></plist>
PL
# 有出稿 / 预审在后台跑时先等它们跑完再重启：macOS 按「谁启动的」给读 ~/Documents 的权限，
# 机器人一重启，留下来的子进程就读不了 Documents（出稿中途丢权限、demo 传不上去就是这个原因）。
# 急着部署可以 FORCE=1 跳过等待（正在跑的任务大概率会在中途失败）。
busy() { pgrep -f -- "--add-dir $HOME/Library/Application Support/prd-review-shadow" >/dev/null; }
if [[ -z ${FORCE:-} ]] && busy; then
  echo "后台还有出稿 / 预审在跑，等它们跑完再重启机器人（最多 90 分钟；Ctrl-C 取消，FORCE=1 跳过）…"
  for i in {1..540}; do busy || break; sleep 10; done
  busy && { echo "等了 90 分钟还没跑完，没有重启。代码已同步，稍后再跑一次部署。" >&2; exit 1; }
fi
launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
echo "deployed to $DST"
