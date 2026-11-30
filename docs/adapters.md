# 接入别的办公工具

流水线和外部平台打交道的地方分三层，每层都可以单独换。现在实现了的：

| 层 | 现在支持 | 配置 |
| --- | --- | --- |
| 聊天（消息、按钮、表单） | Slack、飞书 / Lark，或不接（`none`，只用看板） | `CHAT` |
| 文档和台账 | 飞书文档 + 多维表格 | 文档在定时任务提示词里；台账 `LEDGER` |
| 需求来源 | Meegle（飞书项目） | 定时任务提示词第 1 步；回写 `TRACKER` |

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

预审详情、产品版文档、周报都是定时任务写的，代码里不碰。改 `scheduled-task/prd-review-shadow.md` 第 5、5.5 步，把 lark-cli 换成对应工具；文档结构照 `templates/` 的样例（样例是飞书文档 XML，换平台时按同样的标题层级和表格写）。

## 需求来源：Jira、Linear、TAPD……

- **找候选需求**：改定时任务第 1 步，输出同样的候选列表（需求编号、名称、PRD 链接、当前节点、产品经理）。
- **需求链接**：`config.env` 里的 `TRACKER_STORY_URL`，`{id}` 会换成需求编号。
- **往后排时回写排期**：现在只有 Meegle（`bot/prompts/meegle-writeback.md`，由机器人起的 Claude 照着写）。别的工具可以照这份提示词另写一份；不需要回写就设 `TRACKER=none`。
