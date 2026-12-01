# 接入别的办公工具（含轻量非飞书 / Meegle 适配）

流水线和外部平台打交道的地方分三层，每层都可以单独换。现在**开箱即用**的组合：

| 层 | 现在支持 | 配置 |
| --- | --- | --- |
| 聊天（消息、按钮、表单） | Slack、飞书 / Lark，或不接（`none`，只用看板；可选 `PM_CHANNEL=slack-as-me`） | `CHAT` |
| 文档和台账 | 飞书文档 + 多维表格；或纯本机 Markdown（`DOCS=local-md` + `LEDGER=none`，零 `lark-cli`） | `DOCS`、`LEDGER` |
| 需求来源 | Meegle（飞书项目）、**GitHub Issues（`gh` 命令行）**、**Linear**、**本机 Markdown 目录（`local-md`）**，或 `none` | `TRACKER` |

## 5 分钟本地试跑（零飞书、零 Meegle）

想先在本机完整跑通一次预审，不需要飞书、Meegle 或任何聊天机器人：

1. 创建一份最小 `config.env`（也可以从 [config.example.env](../config.example.env) 复制后修改）：

```bash
CHAT=none
TRACKER=local-md
DOCS=local-md
LEDGER=none
DESIGN_REPO=/你的设计系统仓库路径
PRD_DIR=$PWD/examples/prds
```

2. 跑一次自检（不会再要求 `lark-cli`、Meegle 或飞书 `open_id`）：

```bash
scripts/check-setup.sh
```

3. 试跑候选发现与 PRD 快照（用仓库自带的虚构样例 [examples/prds/member-points-prd.md](../examples/prds/member-points-prd.md)）：

```bash
python3 scripts/tracker-discover.py local-md --prd-dir examples/prds
python3 scripts/prd_text.py snapshot member-points examples/prds/member-points-prd.md
```

4. 生成轻量版定时任务模板（自动选用 [scheduled-task/adapters/prd-review-local-md.md](../scheduled-task/adapters/prd-review-local-md.md)）：

```bash
python3 scripts/install-tasks.py --write
```

5. 也可以直接在设计系统仓库里启动 Claude Code，让它用 `prd-review` skill 预审 `examples/prds/member-points-prd.md`，再把生成的 `outbox/review-*.json` 转成产品版 Markdown 草稿：

```bash
python3 scripts/tracker-discover.py render-pm-doc --review <outbox/review-xxx.json> --out pm-docs/member-points.md
```

> 本地 Markdown 产品版文档的结构和去术语措辞见 [templates/pm-doc-example.md](../templates/pm-doc-example.md)。

## 开箱即用：GitHub Issues（`gh` 命令行）+ Markdown PRD

**零额外 MCP**，只用本机已登录的 GitHub CLI（[gh](https://cli.github.com)，`gh auth login`）。

1. `config.env` 填这几行：

```bash
CHAT=none
TRACKER=github
DOCS=local-md
LEDGER=none
DESIGN_REPO=$HOME/Projects/design-system
GITHUB_REPO=your-org/your-app
GITHUB_DESIGN_LABEL=design-review
# 可选：若 Issue 正文里引用了本地 Markdown PRD 路径（如 PRD: docs/prds/xxx.md），填存放目录；留空则直接读 Issue 正文
# PRD_DIR=$HOME/Projects/your-app/docs/prds
```

2. 跑 `scripts/check-setup.sh` 验证 `gh` 登录状态与配置，再跑 `python3 scripts/install-tasks.py --write`。脚本会自动选用 [scheduled-task/adapters/prd-review-github.md](../scheduled-task/adapters/prd-review-github.md) 并填好仓库和标签。
3. 命令行单独验证发现逻辑（只读）：

```bash
python3 scripts/tracker-discover.py github --repo your-org/your-app --label design-review
```

4. **发给产品必须经过设计师确认**：定时任务对 GitHub 严格只读（只调 `gh issue list` / `gh issue view`），绝不自动评论 Issue。预审后只在看板 `outbox/` 和本机 `pm-docs/` 生成问题草稿；设计师在看板上预览、删改、确认后，可复制发给产品，或在终端手动贴回 Issue：

```bash
gh issue comment <issue编号> --repo your-org/your-app --body-file <你确认后的草稿.md>
```

## 开箱即用：Linear + Markdown PRD

通过 Claude Code / Claude 应用里的 Linear MCP 只读拉取候选 Issue，报告和产品版问题单写成本机 Markdown。

1. 在 Claude 里连上 Linear MCP（跑 `claude mcp list` 确认状态为 `Connected`；名字不是 `linear` 就在 `config.env` 写 `LINEAR_MCP_NAME=<名字>`）。
2. `config.env` 填这几行：

```bash
CHAT=none
TRACKER=linear
DOCS=local-md
LEDGER=none
DESIGN_REPO=$HOME/Projects/design-system
LINEAR_TEAM=ENG
LINEAR_DESIGN_LABEL="Design Review"
TRACKER_STORY_URL=https://linear.app/<your-workspace>/issue/{id}
# 可选：若 Issue 描述引用了本地 Markdown PRD 路径，填目录
# PRD_DIR=$HOME/Projects/your-app/docs/prds
```

3. 跑 `scripts/check-setup.sh` 检查 Linear MCP 和配置，再跑 `python3 scripts/install-tasks.py --write`，自动选用 [scheduled-task/adapters/prd-review-linear.md](../scheduled-task/adapters/prd-review-linear.md)。
4. 同样遵守「只读 + 人确认后再发给产品」约束：任务不自动给 Linear Issue 写评论或改状态，问题草稿放进看板和 `pm-docs/` 由设计师核对后发出。

## 聊天：钉钉、企业微信……

代码在 `bot/src/chat/`。

1. 读 `model.ts`：消息是几种块（正文、灰字、一行按钮 + 「⋯」、顶部卡片、表格、列表），表单是几种字段（文本、多选、单选、说明）。`ui.ts`、`agent-chat.ts`、`ds-backlog.ts` 里所有消息和表单都只用这些。卡片、表格、列表平台没有对应零件时，用 `blockText` 写成文字（飞书就是这样做的）。
2. 新建一个文件（比如 `dingtalk.ts`），导出 `createXxx(): Messenger`，实现接口里的方法：
   - `post` / `update`：把块画成平台的卡片。按钮要带上操作名和 value，点了以后能找回来。
   - `openForm` / `onSubmit`：平台有弹框就用弹框；没有就像飞书那样发一张表单卡片。
   - `onAction`：平台的按钮回调进来后，找到注册的处理函数，传 `{ action, value, user, ref }`。平台要求几秒内回应的，先回应再在后台处理。
   - `post`、`uploadImages` 可以带 `thread`：挂在某条消息下面（汇总消息下的每件事、出稿结果下的截图）。平台没有消息串就用引用回复。
   - `onMessage`、`setStatus`：有人私信机器人时把文字交给 Tog（只收真人发的文字，不收机器人自己的）；`setStatus` 是「正在查…」这类状态，平台不支持就什么都不做。
   - `userByEmail`、`userEmail`、`dm`、`reply`、`sendText`、`uploadImages`、`permalink`。
3. 在 `chat/index.ts` 里加一行，让 `CHAT=dingtalk` 选到它。
4. `run.sh` 和 `scripts/deploy-bot.sh` 里按 `CHAT` 加上取凭证的分支（凭证放钥匙串）。
5. 可以参考 `feishu.ts`，它是「没有弹框」的平台怎么做的例子。

文字标记统一用 `*粗体*`、`<链接|文字>`、`<@用户 id>`，适配器负责转换成平台自己的写法（见 `feishu.ts` 的 `toLarkMd`）。

## 台账：Notion 数据库、Google Sheets……

台账有两个地方写：

- **定时任务**（`scheduled-task/prd-review-shadow.md` 第 5.5 步）：建行、更新预审结果。改成用对应的 MCP 或命令行。
- **机器人**（`bot/src/ledger.ts`）：设计在按钮上做了决定（出稿中、快审通过、暂停）时改「阶段」「下一步」。在 `ledgerUpdate` 里加一个分支，按需求编号找到那一行并更新字段。

只想先跑起来，可以设 `LEDGER=none`，机器人就不写台账。

## 文档：Notion、语雀、钉钉 / 企业微信文档……

预审详情、产品版文档、周报都是定时任务写的，代码里不碰。不需要飞书时可直接设 `DOCS=local-md` 输出本地 Markdown（参照 [templates/pm-doc-example.md](../templates/pm-doc-example.md)）；要接 Notion、语雀等平台，改 `scheduled-task/prd-review-shadow.md` 第 5、5.5 步，把 `lark-cli` 换成对应工具。

## 更多需求来源：Jira、TAPD……

- **找候选需求**：参照 [scheduled-task/adapters/](../scheduled-task/adapters/) 新建一份模板，第 1 步输出同样的候选列表（需求编号、名称、PRD 路径或链接、当前节点、产品经理），并在 `scripts/install-tasks.py` 和 `scripts/check-setup.sh` 里加对应分支。
- **需求链接**：`config.env` 里的 `TRACKER_STORY_URL`，`{id}` 会换成需求编号。
- **往后排时回写排期**：现在只有 Meegle（`bot/prompts/meegle-writeback.md`，由机器人起的 Claude 照着写）。非 Meegle 的 `TRACKER`（`github` / `linear` / `local-md` / `none`）会自动跳过 Meegle 回写，不会误操作。
