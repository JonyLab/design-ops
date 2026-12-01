# design-ops

一个 UX 设计师的个人设计流水线，用 Claude 搭的：PRD 进入设计环节后，自动预审、把要先定的问题送到产品手里、收回答复、汇总成台账和周报，再一键让 AI 出可交互的设计稿。

[English summary below](#english)

> 这是从一套真实在用的流水线里抽出来的**参考实现**，不是装上就能用的产品。它依赖 Claude 应用的定时任务和 Claude Design；聊天、文档台账、需求来源这三层做成了可替换的，现在开箱支持 **全飞书**（飞书机器人 + 飞书文档 / 多维表格 + Meegle）、**Slack + 飞书文档**，以及**零飞书 / 零 Meegle 轻量模式**（GitHub Issues `gh` / Linear / 本机 Markdown PRD），别的工具照 [docs/adapters.md](docs/adapters.md) 接。

## 它解决什么问题

设计师常在 PRD 已经排进迭代后才拿到它，然后发现缺状态、缺权限、缺失败提示、前后矛盾，来回问产品又耗掉几天。这套流水线把这些检查前移、自动化：

- **预审**：需求一停到设计节点，就按一份检查清单读 PRD，分出 P0（不定就没法出稿）、P1（出稿时一起定）、P2（上线后再改），并判断每个页面设计该怎么参与。
- **问产品**：P0 整理成一份给产品看的文档（去掉设计术语），**设计师预览、删改、确认后**才私信给产品；产品在聊天里（Slack 或飞书）逐条选答复。
- **台账和周报**：所有需求进飞书多维表格，周报只写本周变化和重点。
- **AI 出稿**：设计师勾选页面，后台的 Claude 用团队设计系统的真组件出可交互的稿，截图私信回来，设计师快审通过或重出。
- **看板**：本机一个网页控制台，看谁在等谁、等了多久、哪条该催；带一键脱敏，方便截图演示。
- **质检和指标**：预审、出稿结果私信前先机器质检，不合格自动退回重做；看板上有设计目标（预审比研发开工早几天、P0 赶在开工前定下的比例）、流水线指标和预审准确度。
- **影子决策**：要你拍板的地方（快审、出哪些页、P0 原样发还是删改），agent 先给建议、记一致率。某类决定一致率够高，就可以考虑交给 agent 自己定；对外发给产品永远由你确认。

## 整条流水线

```
Meegle（停在设计节点的需求）
   │  定时任务 prd-review-shadow，工作日每 30 分钟
   ▼
prd-review 预审 ──▶ 报告 ──▶ 飞书「预审详情」文档 + 台账 + 本周周报
   │
   └─▶ 预审结果交给机器人 ──▶ 私信设计师（一个需求一条）
          ├─ [发给产品]（P0 有变化时）──▶ 预览可删改 ──▶ 私信产品 ──▶ 逐条答复 ──▶ 回填文档和台账
          └─ [开始出稿] / [按答复出稿] ──▶ 出稿任务 ──▶ 定时任务 ai-draft-runner 领取
                 网页端在 Claude Design 里用设计系统出可交互的稿（APP 页出 Figma）
                 ──▶ 截图和分享链接私信设计师 ──▶ [快审通过] / [重出]
```

设计系统待优化（每周一 10:00，定时任务 ds-backlog-weekly；设计系统代码由你自己改）：
```
发现：出稿「缺口」、体检「设计系统不支持」、Tog 答问、设计系统自查 → 最多 5 条，附对设计系统的影响评估
过目（Slack）→ 待办池（只在看板；8 周没再出现自动归档，再出现回到池里）
→ 排进本迭代 / 下个迭代（看板）→ 这时才建 Meegle 个人需求
→ 开工（看板一键开 Claude 对话：出组件方案 / 改 设计系统仓库 代码）→ Meegle 点完成
→ 发布设计系统新版（没发就提醒）→ 生效：写进 Tog 知识库，进行中手拼过的需求一键「换新组件重出」，已过稿的提醒你知会研发
→ 之后的周整理验证：发布后的新稿子不再出现记「确认生效」，又出现记「修了没生效」
```

几条刻意的设计：

- **发给产品必须经过设计师确认**，机器人不会自己发。
- 每条消息一个主按钮、最多 3 个，其余收进「⋯」。
- PRD 小改先用便宜的模型判断影不影响设计，不影响就不重审、不打扰人。
- 定时任务和机器人之间只靠本地文件夹里的 JSON 文件传消息（先写 `.tmp` 再改名），互不依赖。
- 研发、产品可以直接私信 Tog 问设计问题：设计 agent 按「自己答 / 先答后报 / 交给设计师」三档回答，设计师答过的问题存进知识库，下次同类问题照答。

## 目录

| 路径 | 是什么 |
| --- | --- |
| `skills/prd-review/` | 通用版预审规则（检查清单、分档、输出模板）。放进你设计系统仓库的 `.claude/skills/` 下用，按团队情况改 |
| `scheduled-task/` | Claude 定时任务的提示词：`prd-review-shadow`（预审，[adapters/](scheduled-task/adapters/) 下带 GitHub Issues / Linear / 本地 Markdown 轻量版模板）、`ai-draft-runner`（AI 出稿）、`ds-backlog-weekly`（设计系统待优化周整理，可选） |
| `bot/` | 「设计助手」机器人（Slack 或飞书，都用长连接，不需要公网地址）和本机看板，见 `bot/README.md` |
| `docs/` | [feishu-setup.md](docs/feishu-setup.md)（用飞书当聊天平台）、[adapters.md](docs/adapters.md)（GitHub Issues / Linear / 本地 Markdown 5 分钟试跑，以及接钉钉、企业微信、Notion、Jira 等） |
| `examples/prds/` | 虚构的本地 Markdown PRD 样例（[member-points-prd.md](examples/prds/member-points-prd.md)），不连飞书 / Meegle 也能几分钟试跑整套发现、快照和预审 |
| `templates/` | 产品版文档（飞书 XML 及轻量 Markdown 版 [pm-doc-example.md](templates/pm-doc-example.md)）、技术方案型文档、周报样例；`ux-principles.md` 是体验原则（复杂留给系统），预审、出稿、快审前体检都读它 |
| `scripts/` | 配置自检（`check-setup.sh`）、定时任务安装（`install-tasks.py`）、轻量需求发现（`tracker-discover.py`）、部署、备份、PRD 文本快照与比较（`prd_text.py`，支持飞书 / GitHub / 本地 Markdown）、画布导出、发布出稿等维护脚本 |
| `bot/src/design-agent.ts`、`bot/prompts/design-agent.md` | 设计 agent（Tog 答问）：给需求编号和问题，查这条需求的材料、预审报告和设计系统，按三档回答。命令行 `cd bot && bun src/design-agent.ts <编号> "<问题>" [--as 研发]`；考题 `python3 scripts/agent-eval.py`（`evals/design-agent/`） |
| `evals/prd-review/` | 预审规则的固定考题：改了 prd-review 后跑 `scripts/prd-eval.py run`，和标准答案比分档、分流、P0。附一道虚构的示例题 |
| `操作说明.md` | 设计师日常怎么用看板和机器人 |

## 依赖

- macOS（机器人用 launchd 常驻，凭证放钥匙串）
- [Bun](https://bun.sh)
- Claude 桌面应用：定时任务、Claude Design（出稿用）
- 聊天平台二选一：Slack 工作区（能装自建 App），或飞书 / Lark（能建企业自建应用）；也可以设 `CHAT=none` 只用本机看板
- 需求与文档（二选一）：
  - **飞书 + Meegle 完整版**：`lark-cli`（读 PRD、写文档和多维表格）+ Meegle MCP
  - **轻量开源版（零飞书、零 Meegle）**：GitHub Issues（只需本机 `gh` 命令行，零额外 MCP）、Linear MCP，或直接用本机 Markdown PRD 目录（`TRACKER=local-md`、`DOCS=local-md`、`LEDGER=none`）
- 一个放设计系统的代码仓库（预审要读它的组件登记表，出稿要用它的组件）

## 上手

**先跑一次自检**，它会逐项告诉你还缺什么、去哪里改（只读，不改任何东西）。下面每做完一步都可以再跑一次：

```bash
scripts/check-setup.sh
```

### 必需（按顺序做）

| # | 做什么 | 在哪 | 做完的样子 |
| --- | --- | --- | --- |
| 1 | 装好 [Bun](https://bun.sh)、[Claude 桌面应用](https://claude.ai/download)、[Claude Code 命令行](https://docs.claude.com/en/docs/claude-code/setup)（`claude`，要登录）、[飞书命令行 lark-cli](https://github.com/larksuite/cli)（装完 `lark-cli auth login`）；Claude 应用里连上 Meegle（飞书项目）MCP（[@lark-project/meegle](https://www.npmjs.com/package/@lark-project/meegle)） | 本机 | 自检「命令行工具」全绿 |
| 2 | `cp config.example.env config.env`，填 `CHAT`、`DESIGNER_EMAIL`、`DESIGN_REPO`、`TRACKER_STORY_URL`、`MEEGLE_PROJECT_KEY`（每项的说明在 [config.example.env](config.example.env) 里） | `config.env` | 自检「配置文件」必需项全绿 |
| 3 | 建聊天机器人（**可跳过**：不想建就在 config.env 设 `CHAT=none`，只用本机看板，见下面「不建机器人」）：飞书照 [docs/feishu-setup.md](docs/feishu-setup.md)（[飞书开发者后台](https://open.feishu.cn/app)，国际版 [Lark](https://open.larksuite.com/app)）；Slack 点 [新建 App](https://api.slack.com/apps?new_app=1) → 「From a manifest」，粘贴 [bot/slack-manifest.json](bot/slack-manifest.json)，再在 App 设置里生成 App-level token。凭证存进钥匙串（命令见下） | 飞书 / Slack 后台、钥匙串 | 自检「凭证」全绿 |
| 4 | 把 [skills/prd-review/](skills/prd-review/) 拷到设计系统仓库的 `.claude/skills/prd-review/`，按团队的设计规范改检查清单（[checklist.md](skills/prd-review/references/checklist.md)、[systems.md](skills/prd-review/references/systems.md)） | 设计系统仓库 | 自检「预审规则」绿 |
| 5 | 定时任务：在 config.env 填好「定时任务里的值」那一组（Meegle、飞书 open_id、Claude Design 设计系统等），跑 `python3 scripts/install-tasks.py` 看会填什么，再加 `--write` 生成。应用里已经建了的任务会直接更新；还没建的，在 Claude 应用新建同名任务 `prd-review-shadow`（预审）、`ai-draft-runner`（AI 出稿），内容粘贴生成在 `build/tasks/` 的文件。模板在 [scheduled-task/](scheduled-task/)，不用手改 | Claude 应用 → 侧边栏「已计划」 | 自检「定时任务」全绿 |
| 6 | `cd bot && bun install`，然后 [scripts/deploy-bot.sh](scripts/deploy-bot.sh) 部署机器人（部署前会自动跑类型检查） | 本机 | 自检「机器人和看板」全绿，看板在 <http://localhost:4317> |

Slack 凭证（在 [Slack App 后台](https://api.slack.com/apps) 选你的 App：Bot token 在「OAuth & Permissions」，App-level token 在「Basic Information → App-Level Tokens」；飞书的见 [feishu-setup.md](docs/feishu-setup.md#5-本机配置)）：

```bash
security add-generic-password -s prd-review-bot-token -a "$USER" -w
```

```bash
security add-generic-password -s prd-review-app-token -a "$USER" -w
```

定时任务模板里的占位都由 config.env 填，**不用手改任务**（`install-tasks.py` 会把仓库路径也换成你本机的）：

| config.env | 填什么 | 去哪查 |
| --- | --- | --- |
| `MEEGLE_PROJECT_KEY` | Meegle 空间的 project_key | Meegle 空间设置 |
| `DESIGNER_OPEN_ID` | 你的飞书 open_id | `lark-cli contact +get-user`（不带参数就是查自己） |
| `DESIGN_SYSTEM_URL` | Claude Design 里设计系统的链接 | 在 [Claude Design](https://claude.ai) 打开设计系统，复制地址栏 |
| `DESIGN_TYPE_URL` | Claude Design 里「Design」类型的链接 | 同上，打开 Design 类型 |
| `DESIGN_SAMPLE_CANVAS_URL`（可选） | 你用同一套设计系统做过的一张画布，AI 出稿照它组织 | 同上 |
| `FIGMA_LIBRARY_FILEKEY`（可选） | APP 组件库 | 在 [Figma](https://www.figma.com) 打开组件库，链接里 `/design/` 后面那段 |
| `BUSINESS_LINES`（可选） | 台账「业务线」列的选项，用 / 分隔 | 你们团队的业务线，和 [systems.md](skills/prd-review/references/systems.md) 对齐 |

改了应用里的任务想提交回仓库，跑 `scripts/backup-task.sh`：你的值会自动换回占位，不会把配置提交上去。

机器人自己用的提示词（`bot/prompts/`）里的 Meegle 占位**不用改文件**：在 `config.env` 里填 `MEEGLE_*`，机器人读提示词时自动替换。

定时任务从 `~/Documents/prd-review-shadow` 读写运行数据，机器人第一次启动后建一个链接（自检会提示）：

```bash
ln -s "$HOME/Library/Application Support/prd-review-shadow" ~/Documents/prd-review-shadow
```

### 不建机器人（只用看板）

`config.env` 设 `CHAT=none`，跳过第 3 步。预审、AI 出稿照常，区别在和产品的那一段：

| 平时由机器人做 | 只用看板时 |
| --- | --- |
| 通知你（预审完、出稿完、产品答复） | 看板就是待办，打开看「轮到你」 |
| 把问题私信给产品 | 在看板点「发给产品」，确认时文字复制到剪贴板，你自己用聊天发（或用你的 Slack 直接发，见下） |
| 产品在表单里逐条答 | 产品回你以后，在卡片上点「记下答复」，把答复贴到每段「答：」后面 |
| 催一下、到期按建议答案处理 | 「催一下」同样是复制后自己发；不自动按建议答案处理（产品不知道这条规矩） |
| Tog 答问 | 没有 |

**再省一步：用你自己的 Slack 发**（`PM_CHANNEL=slack-as-me`）。不用复制粘贴：看板上确认后，AI 用你的 Slack 账号把问题私信给产品（产品看到的是你本人发的）；之后每隔 20 分钟读一次这段私信，产品回了，卡片会提示「产品回复了，待你核对」，「记下答复」里已经填好 AI 读到的答复，你核对、改好再记下。前提是 Claude Code 里连上了 Slack 连接器（`claude mcp list` 里状态是 Connected；名字不是默认的就在 config.env 写 `SLACK_MCP_NAME`），自检会检查。安全上：发消息的 AI 只能发你确认过的这一条，读私信的 AI 只能读这一段、没有发消息的权限，产品写的内容只当资料。

以后想用机器人，把 `CHAT` 改成 `slack` 或 `feishu`、补上第 3 步再部署，数据和流程都不变。

### 不用飞书 / Meegle（GitHub Issues / Linear / 本地 Markdown 试跑）

团队不用飞书和 Meegle 时，直接在 `config.env` 切到轻量模式，自检 `scripts/check-setup.sh` 和定时任务生成器 `python3 scripts/install-tasks.py --write` 会自动跳过 `lark-cli`、飞书 `open_id` 和 Meegle 检查，改查你选的轻量前置条件：

| 组合 | `config.env` 关键项 | 对应模板与说明 |
| --- | --- | --- |
| **本地 Markdown 试跑**（零外部账号） | `CHAT=none`、`TRACKER=local-md`、`DOCS=local-md`、`LEDGER=none`、`PRD_DIR=$PWD/examples/prds` | [prd-review-local-md.md](scheduled-task/adapters/prd-review-local-md.md)、样例 [member-points-prd.md](examples/prds/member-points-prd.md) |
| **GitHub Issues + Markdown PRD**（零额外 MCP，只用 `gh`） | `TRACKER=github`、`DOCS=local-md`、`LEDGER=none`、`GITHUB_REPO=owner/repo`、`GITHUB_DESIGN_LABEL=design-review` | [prd-review-github.md](scheduled-task/adapters/prd-review-github.md)（只读查 Issue，绝不自动评论） |
| **Linear + Markdown PRD** | `TRACKER=linear`、`DOCS=local-md`、`LEDGER=none`、`LINEAR_TEAM=ENG`、`TRACKER_STORY_URL=https://linear.app/<ws>/issue/{id}` | [prd-review-linear.md](scheduled-task/adapters/prd-review-linear.md)（只读查 Linear MCP） |

完整 5 分钟本地试跑步骤（发现 → 快照 → 预审 → 生成产品版 Markdown 草稿 [pm-doc-example.md](templates/pm-doc-example.md)）见 [docs/adapters.md](docs/adapters.md)。所有轻量模式同样遵守硬约束：**发给产品或贴到 Issue 评论前，必须经设计师预览、删改和确认**。

### 可选功能（不配不影响主流程）

| 功能 | 要配什么 |
| --- | --- |
| 看板「转给其他设计师」时一并改 Meegle 角色 | `MEEGLE_DESIGNER_ROLE` |
| 看板「项目」页 | `MEEGLE_PROJECT_TYPE`、`MEEGLE_FIELD_LINKED_PROJECT`、`MEEGLE_PROJECT_FIELDS`、`TRACKER_PROJECT_URL` |
| AI 出稿发布说明页和可操作 demo | `SHARE_BASE_URL`、`SHARE_UPLOAD_URL`（[scripts/share-upload.sh](scripts/share-upload.sh) 按你的分享平台改） |
| Tog 答问（研发、产品私信 Tog 问设计问题） | Slack 加 `im:history`、`assistant:write` 并订阅 `message.im`（[manifest](bot/slack-manifest.json) 里已写）；飞书订阅「接收消息」事件（[feishu-setup.md](docs/feishu-setup.md#3-配回调) 第 3 步）；`DS_SKILL_DIR` 指向设计系统规范，让 Tog 能照规范答 |
| 设计系统待优化周整理 | 定时任务 `ds-backlog-weekly`（[scheduled-task/ds-backlog-weekly.md](scheduled-task/ds-backlog-weekly.md)）；排进迭代建单要 `MEEGLE_PERSONAL_TEMPLATE` |
| 台账写飞书多维表格 | 建一张多维表格（字段见 [prd-review-shadow.md](scheduled-task/prd-review-shadow.md) 第 5.5 步），把 `{"ledger": {"base_token": "…", "table": "…", "url": "…"}}` 写进运行数据 `state.json` 顶层；不用就在 config.env 设 `LEDGER=none` |

自检全绿以后，日常怎么用看 [操作说明.md](操作说明.md)；接钉钉、企业微信、Notion、Jira 等看 [docs/adapters.md](docs/adapters.md)。

## 运行数据（不在仓库里）

默认在 `~/Library/Application Support/prd-review-shadow/`：

| 路径 | 是什么 |
| --- | --- |
| `state.json` | 每条需求的预审状态、P0、文档链接；`force_all` / 单条 `force_review` 用来强制重审 |
| `reports/` | 每次预审的完整报告（markdown） |
| `outbox/`、`replies/`、`bot-state.json`、`events.jsonl` | 机器人的消息队列、产品答复、机器人状态、周报事件 |
| `draft-jobs/`、`draft-results/` | 出稿任务和结果、截图、画布导出包 |
| `outbox/ds_backlog-<周>.json`、`ds-audit.json` | 设计系统待优化周清单（机器人收走后私信你）、设计系统自查轮到哪个章节 |
| `agent-qa.jsonl`、`agent-feedback.jsonl`、`agent-knowledge.jsonl` | Tog 答问记录、好评差评和设计师的判定、知识库（设计师亲自答过的问题） |
| `run.lock` | 防止两次运行同时进行；手动改 `state.json` 前先确认它不在 |

几个常用的查询：

- 远期需求：设计开始在 10 个工作日以后（或点过「往后排」）的，首次预审照做，之后 PRD 再改不重审、不私信，看板标「远期 · M.DD 重审」，到设计开始前 5 个工作日自动重审一次。判断用 `python3 scripts/far.py <需求编号>`（`--all` 看全部）。
- 查一条需求的来龙去脉：`cd bot && bun src/why.ts <需求编号或名字片段>`。先说现在卡在哪、等谁、定时任务还会不会再看它，再按时间列出每一步。只读。

## 凭证

只放 macOS 钥匙串，不写进代码和配置文件：

| 名称 | 用途 |
| --- | --- |
| `prd-review-bot-token` | Slack Bot token（xoxb-） |
| `prd-review-app-token` | Slack App-level token（xapp-，Socket Mode 用） |
| `prd-review-feishu-app-id` | 飞书应用 App ID |
| `prd-review-feishu-app-secret` | 飞书应用 App Secret |

只需要存你用的那个平台的。机器人起的 Claude 子进程会去掉所有聊天平台的 token 和密钥。

## 许可证

MIT

---

<a id="english"></a>

## English

**design-ops** is a personal design pipeline for a UX designer, built on Claude. When a requirement reaches the design stage it:

1. **Pre-reviews the PRD** against a checklist and sorts gaps into P0 (blocks design), P1 (settle while designing) and P2 (fix after launch), and decides how much design involvement each page needs.
2. **Sends the P0 questions to the PM** as a plain-language doc. The designer always previews and confirms before anything goes out. The PM answers item by item in chat (Slack or Feishu/Lark).
3. **Keeps a ledger and a weekly digest** in Feishu/Lark Base and Docs.
4. **Drafts designs with AI**: the designer picks pages, Claude builds interactive mockups with the team's real design-system components, and sends screenshots back for a quick approve-or-redo.
5. **Local dashboard** showing who is waiting on whom, with a one-click redact mode for demos.

This is a **reference implementation** extracted from a pipeline in daily use, not a turnkey product. It relies on Claude desktop scheduled tasks and Claude Design. Chat, docs/ledger and the requirement tracker are pluggable layers: an all-Feishu setup (Feishu bot + Feishu Docs/Base + Meegle), Slack + Feishu Docs, and **lightweight non-Feishu/Meegle adapters** (GitHub Issues via `gh` CLI, Linear MCP, or local Markdown PRDs with `TRACKER=github|linear|local-md`, `DOCS=local-md`, `LEDGER=none`, `CHAT=none`) work out of the box; see [docs/adapters.md](docs/adapters.md) for the 5-minute local dry-run with [examples/prds/member-points-prd.md](examples/prds/member-points-prd.md) or to add DingTalk, WeCom, Notion, Jira, etc. The most reusable parts are the workflow design and the prompts (`scheduled-task/`, `skills/prd-review/`). Prompts and docs are in Chinese.

Stack: TypeScript, Bun, `@slack/bolt` (Socket Mode) or `@larksuiteoapi/node-sdk` (long connection), macOS launchd and Keychain. For setup, run `scripts/check-setup.sh`: it checks every required setting, credential, tool and placeholder and tells you what is missing; the Chinese 「上手」 section above has the full checklist. MIT licensed.
