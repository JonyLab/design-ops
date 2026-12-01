# design-ops

设计师个人的设计流水线：PRD 预审 → 问题发给产品 → 收答复 → 台账与周报 → AI 出稿。用户是设计师：回复用中文，少讲实现多讲效果。

先读 `README.md`（整条流水线、目录、运行数据、凭证）和 `bot/README.md`（机器人与按钮）。

## 边界

- **预审规则**：通用版在 `skills/prd-review/`，实际使用时放在设计系统仓库的 `.claude/skills/prd-review/`（它要读设计系统和代码库）。
- **定时任务以应用里那份为准**：`~/.claude/scheduled-tasks/<任务>/SKILL.md`。改了之后跑 `scripts/backup-task.sh` 拷回 `scheduled-task/`。
- **运行数据不进仓库**：默认 `~/Library/Application Support/prd-review-shadow/`。手动改 `state.json` 前先确认没有 `run.lock`。
- **机器人在 launchd 里跑，读不了 `~/Documents`**（macOS 隐私保护）。改完 `bot/` 跑 `scripts/deploy-bot.sh` 部署并重载（部署前会先跑类型检查和看板脚本检查，不过不部署）；本地调试 `bot/run.sh` 前先 `launchctl unload ~/Library/LaunchAgents/local.design-ops.prd-review-bot.plist`，避免两个进程同时连聊天平台。日志 `~/Library/Logs/prd-review-bot.log`。
- **配置在 `config.env`**（从 `config.example.env` 复制，不进仓库）。新加配置项、要用户自己填的占位或依赖时，同步加进 `scripts/check-setup.sh` 和 README「上手」，让下一个人跑自检就知道缺什么。`bot/prompts/` 里要填的值走 `store.ts` 的 `fillPrompt` 从配置读，不要让人改提示词文件。**凭证只在钥匙串**，不打印、不落盘、不写进代码。
- **发给产品必须经过设计师确认**：任何新功能都不能绕过「发给产品」这一步。
- **平台相关的代码只放在适配层**：聊天在 `bot/src/chat/`（`CHAT=slack|feishu|none`），台账在 `bot/src/ledger.ts`（`LEDGER=feishu-base|none`），需求来源与文档输出通过 `TRACKER=meegle|github|linear|local-md|none` 和 `DOCS=feishu|local-md` 切换（轻量定时任务模板在 `scheduled-task/adapters/`，发现脚本在 `scripts/tracker-discover.py`），Meegle 回写在 `bot/src/meegle.ts`。`index.ts`、`board.ts`、`ui.ts`、`agent-chat.ts` 不直接调任何平台；新消息和表单用 `chat/model.ts` 的结构写。说明见 `docs/adapters.md`。
- Slack App 权限：`chat:write`、`im:write`、`users:read`、`users:read.email`、`files:write`，Tog 代理对话另要 `assistant:write`、`im:history`（改 `bot/slack-manifest.json`）。飞书应用权限见 `docs/feishu-setup.md`。

## 约定

- TypeScript + Bun；Slack 用 `@slack/bolt`（Socket Mode），飞书用 `@larksuiteoapi/node-sdk`（长连接）。改完跑 `cd bot && bunx tsc --noEmit`。
- 不要把真实的需求内容、人名、内部链接、文档 token 写进仓库；样例一律用虚构内容。
