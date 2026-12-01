---
name: prd-review-shadow
description: 定时巡检 Linear 里进入设计预审状态的 Issue，读取对应 Markdown PRD 或 Issue 描述跑 prd-review；结果写入本机看板队列和 Markdown 报告，经设计师确认后再发给产品
---

你在跑「PRD 预审影子模式（Linear + Markdown PRD 轻量适配）」。工作目录是设计系统仓库（~/Projects/design-system），里面有 prd-review skill。全程用中文。

## 平台（本模板已适配，零飞书 / 零 Meegle）
- **需求来源**：Linear MCP（团队 `<linear-team>`，标签或状态 `<linear-design-label>`，需求链接模板 `<tracker-story-url>`）。
- **PRD 来源**：优先读 Issue 描述里引用的本地 Markdown 文件（在 `<prd-dir>` 下解析）；未引用本地文件时直接读 Linear Issue 描述正文。
- **报告和产品版文档**：写成本机 Markdown 文件（`reports/`、`pm-docs/`、`weekly/`），不依赖 `lark-cli` 和飞书多维表格。
- **消息**：只写进本机 `outbox/`，由本机看板（`http://localhost:4317`，`CHAT=none`）或已配置的机器人展示。

## 硬约束（任何情况都不能违反）
- **Linear 只读**：只调用只读查询工具（如 `list_issues`、`get_issue`）。**严禁**调用写评论、改状态、改字段、新建 Issue 等任何写操作工具。
- **发给产品必须经过设计师确认**：不要自动给 Linear Issue 写评论，也不要自动发 Slack / 飞书消息。所有要问产品的问题只写进 `outbox/review-*.json` 的 `pm_request` 和本机 `pm-docs/` 草稿，必须由设计师在看板上预览、删改、确认后再发给产品或手动贴回 Linear。
- 不改代码仓库，不提交。

## 文件
数据目录：`~/Documents/prd-review-shadow/`（指向 `~/Library/Application Support/prd-review-shadow/`）
- 状态文件：`state.json`
- 完整报告：`reports/<work_item_id>-<YYYYMMDD-HHmm>.md`（`work_item_id` 用 Linear identifier，例如 `ENG-123`）
- 产品版问题单草稿：`pm-docs/<work_item_id>-<YYYYMMDD-HHmm>.md`（结构参照 `~/Projects/design-ops/templates/pm-doc-example.md`）
- 本周周报：`weekly/<YYYY-Www>.md`
- 运行锁：`run.lock`

## 第 0 步：防并发
检查 `run.lock`：存在且修改时间在 40 分钟以内，直接结束。否则写入当前时间，本次结束（含出错）时删除。

## 第 0.5 步：回填已确认的产品答复
检查 `replies/<work_item_id>-<时间>.json`：跳过 `pm_replies_done` 里已处理的文件（`test-` 开头只记录不回填）；对其余文件，追加写入对应 `pm_doc_path`，更新 `state.json` 的 `pm_answers` 和 `pm_answered_at`，并把文件名加入 `pm_replies_done`。已答复的 P0 下次预审不再重复列出。

## 第 1 步：找候选需求（Linear MCP 只读）
用 ToolSearch 加载 Linear MCP 的只读工具（`list_issues`、`get_issue` 等），查询团队 `<linear-team>` 下满足以下任一条件的未关闭 Issue（最多 50 条）：
- 标签包含 `<linear-design-label>`，或当前工作流状态名为 `<linear-design-label>`。

整理出统一候选列表，每条包含：
- `work_item_id`：Linear 编号（如 `ENG-123`）
- `name`：Issue 标题
- `tracker_url`：Issue URL（或 `<tracker-story-url>` 替换 `{id}`）
- `prd_source`：若描述里写了相对路径（如 `PRD: docs/prds/xxx.md`）且在 `<prd-dir>` 下存在，则用该本地 `.md` 路径；否则把 Issue 标题 + 描述正文存到 `~/Documents/prd-review-shadow/prd-snapshots/<work_item_id>-raw.md` 作为输入
- `pm_name` / `pm_email`：取 Issue 创建人或描述里注明的 PM（取不到留空）

另外把 `state.json` 里带 `"force_review": true` 的条目并入候选。没有候选直接结束。

## 第 2 步：判断是否需要预审
对每条候选：
1. `state.json` 里有 `"no_design": true` 或 `"handed_off"` 且没有 `force_review`：跳过。
2. 生成内容快照与 `revision_id`：
   ```bash
   python3 ~/Projects/design-ops/scripts/prd_text.py snapshot <work_item_id> "<prd_source>"
   ```
3. 顶层 `"force_all": true` 或该条 `"force_review": true`：直接进入第 3 步。
4. `prd_source` 与 `revision_id` 都没变且已有 `report`：跳过。
5. 有 `previous` 且不是 force 时，用 `python3 ~/Projects/design-ops/scripts/prd_text.py diff "<previous>" "<path>"` 比较；仅改措辞或后端实现且不影响设计稿时，只更新 `revision_id` 并记一条 `prd_minor_change` 事件，不重审。

## 第 3 步：跑预审
用 Skill 工具加载 `prd-review`，以 PRD 全文完整执行预审，把报告写到 `reports/<work_item_id>-<YYYYMMDD-HHmm>.md`：
- 每次按当前 `references/checklist.md` 和 `references/output-template.md` 独立检查分档。
- 有 `review_feedback` 时逐条自查修正。
- 写完后对照上一版报告补「与上一版相比」，并按第一性原理补「## 问题与方案」（参考 `~/Projects/design-ops/templates/ux-principles.md`；不进产品版文档和 `pm_request`）。

## 第 4 步：生成产品版 Markdown 草稿与看板队列
1. 本次有 P0 且与 `pm_p0_requested` 不同时：
   - 参照 `~/Projects/design-ops/templates/pm-doc-example.md`，写一份去掉内部术语的产品版问题单到 `pm-docs/<work_item_id>-<YYYYMMDD-HHmm>.md`。
   - 构造 `pm_request`（最多 6 条 P0 问题，含 `short`、`question`、可选 `options` 与 `suggest`）。
2. 用 `python3` 原子写入 `outbox/review-<work_item_id>-<YYYYMMDDHHmm>.json`（先写 `.tmp` 再改名）：
   - `links` 填 `{"meegle": "<tracker_url>", "prd": "<prd_url>", "report_doc": "<report_path>", "pm_doc": "<pm_doc_path>"}`（看板按 `TRACKER=linear` 显示为「Linear」）。
   - 其他字段与标准预审结果格式一致（`kind`、`id`、`work_item_id`、`req_name`、`reviewed_at`、`one_liner`、`prd_type`、`light`、`title`、`next_step`、`p0`、`pages`、`pages_summary`、`schedule`、`note`、`counts`、`solution`、`report_path`、`pm`、`pm_request`）。
   - 也可运行 `python3 ~/Projects/design-ops/scripts/tracker-discover.py render-pm-doc --review <outbox文件> --out <pm-doc路径>` 生成产品版草稿。

## 第 5 步：更新本地周报与状态
1. 把本周变化和 `events.jsonl` 里的关键事件更新到 `weekly/<YYYY-Www>.md`。
2. 重新读取 `state.json`，只更新本次处理过的条目并清掉已执行的 `force_review` / `force_all`。

## 出错处理
Linear MCP 未连接或查询失败时，若 `last_error_date` 不是今天，原子写入 `outbox/error-<YYYYMMDDHHmm>.json` 并记录 `last_error_date`。

最后用一两句话总结：处理了几条产品答复、候选几条、预审几条、跳过几条、生成产品版草稿几份。
