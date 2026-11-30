#!/bin/zsh
# 配置自检：逐项告诉你哪些已经配好、哪些还缺、去哪里改。只读，不改任何东西。
#   scripts/check-setup.sh
# 新加了配置项、占位或依赖，就在这里加一行，下一个人就不会卡住。
setopt NULL_GLOB
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CFG="$ROOT/config.env"
TASKS="$HOME/.claude/scheduled-tasks"
bad=0; warn=0

ok()   { print -P "  %F{green}✓%f $1"; }
miss() { print -P "  %F{red}✗%f $1"; [[ -n ${2:-} ]] && print "      → $2"; bad=$((bad + 1)); }
opt()  { print -P "  %F{yellow}·%f $1"; [[ -n ${2:-} ]] && print "      → $2"; warn=$((warn + 1)); }
head_() { print; print -P "%B$1%b"; }
expand() { print -r -- "${1/#\~/$HOME}"; }

# ---------- 1. 配置文件 ----------
head_ "1. 配置文件 config.env"
if [[ ! -f $CFG ]]; then
  miss "还没有 config.env" "cp config.example.env config.env，再按里面的注释填：$ROOT/config.example.env"
else
  ok "config.env 存在"
  set -a; source "$CFG"; set +a
fi
need() { # 变量名 说明
  if [[ -n ${(P)1:-} ]]; then ok "$1 = ${(P)1}"; else miss "$1 没填" "$2"; fi
}
maybe() { # 变量名 不填会怎样
  if [[ -n ${(P)1:-} ]]; then ok "$1 = ${(P)1}"; else opt "$1 没填（可选）" "$2"; fi
}
need CHAT "slack、feishu，或 none（不建机器人，只用本机看板）"
need DESIGNER_EMAIL "你在聊天平台里的邮箱：机器人私信谁"
need DESIGN_REPO "设计系统仓库的位置"
[[ -n ${DESIGN_REPO:-} && ! -d $(expand "$DESIGN_REPO") ]] && miss "DESIGN_REPO 指向的文件夹不存在：$DESIGN_REPO" "检查路径"
if [[ ${TRACKER:-meegle} == meegle ]]; then
  need TRACKER_STORY_URL "需求链接模板，{id} 会换成需求编号"
  need MEEGLE_PROJECT_KEY "Meegle 空间的 project_key（空间设置里查）：机器人回写排期、同步状态要用"
  maybe MEEGLE_DESIGNER_ROLE "看板「转给其他设计师」时不改 Meegle 上的角色"
  maybe MEEGLE_PERSONAL_TEMPLATE "设计系统待优化排进迭代时建不了 Meegle 单"
  if [[ -n ${MEEGLE_PROJECT_TYPE:-} && -n ${MEEGLE_FIELD_LINKED_PROJECT:-} && -n ${MEEGLE_PROJECT_FIELDS:-} ]]; then
    ok "看板「项目」页的 Meegle 字段都配了"
  else
    opt "看板「项目」页没配全（可选）" "MEEGLE_PROJECT_TYPE、MEEGLE_FIELD_LINKED_PROJECT、MEEGLE_PROJECT_FIELDS 三个都填才有数据"
  fi
  maybe TRACKER_PROJECT_URL "看板「项目」页不显示项目链接"
fi
need DESIGNER_OPEN_ID "你的飞书 open_id（预审文档里 @ 你）：lark-cli contact +get-user"
need DESIGN_SYSTEM_URL "Claude Design 里设计系统的链接：AI 出稿用的组件都从这里来"
need DESIGN_TYPE_URL "Claude Design 里「Design」类型的链接：新建画布用"
maybe DESIGN_SAMPLE_CANVAS_URL "AI 出稿没有样板画布可照着组织"
maybe FIGMA_LIBRARY_FILEKEY "APP 页出不了 Figma 稿"
maybe BUSINESS_LINES "台账「业务线」列只有 APP / 其他"
maybe DS_SKILL_DIR "Tog 答问时读不到设计系统规范，只按预审报告和决策记录答"
[[ -n ${DS_SKILL_DIR:-} && ! -d $(expand "$DS_SKILL_DIR") ]] && miss "DS_SKILL_DIR 指向的文件夹不存在：$DS_SKILL_DIR" "检查路径"
maybe SHARE_BASE_URL "AI 出稿的说明页和 demo 发布不了（scripts/publish-draft.py）"
maybe SHARE_UPLOAD_URL "scripts/share-upload.sh 传不了文件"

# ---------- 2. 命令行工具 ----------
head_ "2. 命令行工具"
tool() { # 命令 用途 怎么装
  if command -v "$1" >/dev/null 2>&1; then ok "$1（$2）"; else miss "找不到 $1（$2）" "$3"; fi
}
tool bun "跑机器人和看板" "安装：https://bun.sh"
CLAUDE="${CLAUDE_BIN:-$HOME/.local/bin/claude}"
if [[ -x $CLAUDE ]]; then
  ok "claude 命令行（$CLAUDE）：机器人用它答问、回写 Meegle、同步状态"
  print "      → 确认已登录：在终端跑一次 claude，能正常对话就行"
else
  miss "找不到 claude 命令行（$CLAUDE）" "安装并登录：https://docs.claude.com/en/docs/claude-code/setup ；装在别处就在 config.env 写 CLAUDE_BIN=路径"
fi
if [[ ${LEDGER:-feishu-base} == feishu-base || ${CHAT:-} == feishu ]]; then
  if command -v lark-cli >/dev/null 2>&1; then
    if lark-cli auth status >/dev/null 2>&1; then ok "lark-cli 已登录（读 PRD、写文档和台账）"; else miss "lark-cli 没登录" "lark-cli auth login"; fi
  else
    miss "找不到 lark-cli（读 PRD、写文档和台账）" "安装：https://github.com/larksuite/cli ，或在 config.env 设 LEDGER=none"
  fi
fi
DATA="${PRD_REVIEW_DIR:-$HOME/Library/Application Support/prd-review-shadow}"
if [[ ${LEDGER:-feishu-base} == feishu-base ]]; then
  if [[ ! -f $DATA/state.json ]]; then
    opt "还没有运行数据 state.json（机器人第一次启动、预审第一次跑之后才有）" "有了以后在顶层写 ledger.base_token / ledger.table，台账才写得进去；不用台账就设 LEDGER=none"
  elif grep -q '"base_token"' "$DATA/state.json"; then ok "台账多维表格已配置（state.json 的 ledger）"
  else miss "LEDGER=feishu-base，但 state.json 顶层没有 ledger.base_token" "建好多维表格后写进去（见 README「可选功能」），或在 config.env 设 LEDGER=none"; fi
fi
[[ -d $ROOT/bot/node_modules ]] && ok "机器人依赖已安装" || miss "机器人依赖没装" "cd bot && bun install"

# ---------- 3. 凭证（钥匙串） ----------
head_ "3. 凭证（钥匙串）"
key() { # 名称 用途
  if security find-generic-password -s "$1" >/dev/null 2>&1; then ok "$1（$2）"; else miss "钥匙串里没有 $1（$2）" "security add-generic-password -s $1 -a \"\$USER\" -w"; fi
}
b0=$bad
case ${CHAT:-slack} in
  none)
    if [[ ${PM_CHANNEL:-} == slack-as-me ]]; then
      name=${SLACK_MCP_NAME:-plugin:engineering:slack}
      line=$("$CLAUDE" mcp list 2>/dev/null | grep -F "$name:")
      if [[ $line == *Connected* ]]; then ok "只用看板，发给产品用你的 Slack（Claude 里的 $name 已连上）"
      else
        miss "PM_CHANNEL=slack-as-me，但 Claude 里的 Slack 连接器 $name 没连上" "跑 claude mcp list 看名字和状态：名字不同就在 config.env 写 SLACK_MCP_NAME=它的名字；没连就在 claude 里 /mcp 登录 Slack"
      fi
    else ok "只用看板（CHAT=none），不需要机器人凭证；发给产品的话在看板上复制后自己发"; fi ;;
  feishu|lark)
    key prd-review-feishu-app-id "飞书应用 App ID"; key prd-review-feishu-app-secret "飞书应用 App Secret"
    (( bad > b0 )) && print "      → 在开发者后台「凭证与基础信息」里找：https://open.feishu.cn/app （Lark：https://open.larksuite.com/app）；步骤见 $ROOT/docs/feishu-setup.md" ;;
  *)
    key prd-review-bot-token "Slack Bot token，xoxb-"; key prd-review-app-token "Slack App-level token，xapp-"
    (( bad > b0 )) && print "      → 还没建 App：https://api.slack.com/apps?new_app=1 → From a manifest，粘贴 $ROOT/bot/slack-manifest.json；已建好的在 https://api.slack.com/apps 里找 token" ;;
esac

# ---------- 4. 预审规则 ----------
head_ "4. 预审规则"
if [[ -n ${DESIGN_REPO:-} && -f $(expand "$DESIGN_REPO")/.claude/skills/prd-review/SKILL.md ]]; then
  ok "prd-review 已放进设计系统仓库"
else
  miss "设计系统仓库里没有 .claude/skills/prd-review/" "把 $ROOT/skills/prd-review/ 拷过去，再按团队规范改检查清单"
fi

# ---------- 5. 定时任务 ----------
head_ "5. 定时任务（Claude 应用 → 侧边栏「已计划」）"
# 要换成你自己的值的占位；<需求编号>、<work_item_id> 这类是运行时填的，不用改
FILL=("<project_key>" "<你的飞书 open_id>" "<你的设计系统 Artifact 链接>" "<Claude Design 里 Design 类型的 type_url>")
task() { # 任务名 用途 必需?
  local f="$TASKS/$1/SKILL.md"
  if [[ ! -f $f ]]; then
    if [[ $3 == need ]]; then miss "还没建定时任务 $1（$2）" "python3 $ROOT/scripts/install-tasks.py --write 生成填好的内容，在 Claude 应用侧边栏「已计划」新建同名任务时粘贴"; else opt "没建定时任务 $1（$2，可选）" "要用就跑 python3 $ROOT/scripts/install-tasks.py --write，再照提示建"; fi
    return
  fi
  local left=() p
  for p in $FILL; do grep -qF -- "$p" "$f" && left+=("$p"); done
  local paths=() q
  # 「Application Support」带空格，单独认；遇到 <占位> 就截在它前面
  for q in ${(fu)"$(grep -oE '~/(Library/Application Support|[A-Za-z0-9_.-]+)(/[A-Za-z0-9_.-]+)*' "$f")"}; do
    [[ -z $q || $q == *prd-review-shadow/?* ]] && continue   # 运行数据里的文件跑起来才有
    if [[ $q == "~/Documents/prd-review-shadow" ]]; then need_link=1; continue; fi
    [[ $q == "~/Library/Application Support/prd-review-shadow" ]] && continue   # 机器人第一次启动时建
    [[ ! -e $(expand "$q") ]] && paths+=("$q")
  done
  if (( ${#left} == 0 && ${#paths} == 0 )); then ok "$1（$2）"; return; fi
  (( ${#left} )) && miss "$1 里还有没换的占位：${(j:、:)left}" "在 config.env 填好对应的值，再跑 python3 $ROOT/scripts/install-tasks.py --write（不用手改任务）"
  (( ${#paths} )) && miss "$1 里这些路径在本机不存在：${(j:、:)paths}" "检查 config.env 的 DESIGN_REPO、DS_SKILL_DIR，再跑 python3 $ROOT/scripts/install-tasks.py --write（会换成本机路径）"
}
need_link=0
task prd-review-shadow "PRD 预审" need
task ai-draft-runner "AI 出稿" need
task ds-backlog-weekly "设计系统待优化周整理" opt
if (( need_link )); then
  if [[ -e $HOME/Documents/prd-review-shadow ]]; then ok "~/Documents/prd-review-shadow 指向运行数据（定时任务从这里读写）"
  else miss "定时任务用的 ~/Documents/prd-review-shadow 不存在" "ln -s \"\$HOME/Library/Application Support/prd-review-shadow\" ~/Documents/prd-review-shadow"; fi
fi

# ---------- 6. 机器人和看板 ----------
head_ "6. 机器人和看板"
if launchctl list 2>/dev/null | grep -q prd-review-bot; then ok "机器人在后台运行"; else miss "机器人没在运行" "$ROOT/scripts/deploy-bot.sh"; fi
PORT=${BOARD_PORT:-4317}
if curl -s -o /dev/null -m 3 "http://localhost:$PORT/"; then ok "看板能打开：http://localhost:$PORT"; else miss "看板打不开（http://localhost:$PORT）" "先让机器人跑起来；日志看 ~/Library/Logs/prd-review-bot.log"; fi

print
if (( bad )); then
  extra=""; (( warn )) && extra="，另有 $warn 项可选没配"
  print -P "%F{red}还有 $bad 项必须处理%f$extra。处理完再跑一次本脚本。"
  exit 1
fi
extra=""; (( warn )) && extra="（$warn 项可选没配，不影响主流程）"
print -P "%F{green}必需项都配好了%f$extra。"
