---
name: prd-review-shadow
description: 定时巡检 GitHub Issues 里带设计预审标签的需求，读取对应 Markdown PRD 或 Issue 正文跑 prd-review；结果写入本机看板队列和 Markdown 报告，经设计师确认后再发给产品
---

你在跑「PRD 预审影子模式（GitHub Issues + Markdown PRD 轻量适配）」。工作目录是设计系统仓库（~/Projects/design-system），里面有 prd-review skill。全程用中文。

## 平台（本模板已适配，零飞书 / 零 Meegle / 零额外 MCP）
- **需求来源**：GitHub Issues（仓库 `<github-repo>`，标签 `<github-design-label>`），通过本机 `gh` 命令行只读查询。
- **PRD 来源**：优先读 Issue 正文里引用的本地 Markdown 文件（在 `<prd-dir>` 下解析）；未引用本地文件时直接读 Issue 正文。
- **报告和产品版文档**：写成本机 Markdown 文件（`reports/`、`pm-docs/`、`weekly/`），不依赖 `lark-cli` 和飞书多维表格。
- **消息**：只写进本机 `outbox/`，由本机看板（`http://localhost:4317`，`CHAT=none`）或已配置的机器人展示。

## 硬约束（任何情况都不能违反）
- **GitHub 只读**：只允许 `gh issue list`、`gh issue view`（通过 `scripts/tracker-discover.py` 和 `scripts/prd_text.py`）。**严禁**在定时任务里调用 `gh issue comment`、`gh issue edit`、加标签或修改任何 Issue 字段。
- **发给产品必须经过设计师确认**：不要自动回复 Issue、不要自动发 Slack / 飞书消息、不要调用 webhook。把待问产品的问题放进 `outbox/review-*.json` 的 `pm_request` 和本机 `pm-docs/` 草稿里，由设计师在看板上预览、删改、确认后再发出或手动贴到 Issue 评论。
- 不改代码仓库，不提交。

## 文件
数据目录：`~/Documents/prd-review-shadow/`（指向 `~/Library/Application Support/prd-review-shadow/`）
- 状态文件：`state.json`
- 完整报告：`reports/<work_item_id>-<YYYYMMDD-HHmm>.md`
- 产品版问题单草稿：`pm-docs/<work_item_id>-<YYYYMMDD-HHmm>.md`（结构参照 `~/Projects/design-ops/templates/pm-doc-example.md`）
- 本周周报：`weekly/<YYYY-Www>.md`
- 运行锁：`run.lock`

## 第 0 步：防并发
检查 `run.lock`：存在且修改时间在 40 分钟以内，直接结束。否则写入当前时间，本次结束（含出错）时删除。

## 第 0.5 步：回填已确认的产品答复
检查 `replies/<work_item_id>-<时间>.json`（设计师在看板「记下答复」或聊天表单里提交的答复）：
1. 跳过 `state.json` 顶层 `pm_replies_done` 里已处理的文件（`request_id` 以 `test-` 开头的是测试，只记进 `pm_replies_done` 不回填）。
2. 对每个新文件：把答复追加写入对应 `pm_doc_path`（如果有），更新 `state.json` 里该需求的 `pm_answers` 与 `pm_answered_at`，把文件名记入 `pm_replies_done`。
3. 已答复的 P0 在下次预审时按答复结论判断，不再重复列为 P0。

## 第 1 步：找候选需求（只读）
运行发现脚本：
```bash
python3 ~/Projects/design-ops/scripts/tracker-discover.py github \
  --repo "<github-repo>" \
  --label "<github-design-label>" \
  --prd-dir "<prd-dir>"
```
（`<prd-dir>` 为空时省略或传空字符串即可，脚本会自动回退为直接读 Issue 正文。）

另外，把 `state.json` 里带 `"force_review": true` 的条目也并入候选列表（设计师手动要求重审，不因标签变化跳过）。
没有候选时直接结束。

## 第 2 步：判断是否需要预审
对每条候选：
1. `state.json` 里有 `"no_design": true` 或 `"handed_off"` 且没有 `force_review`：跳过。
2. 存 PRD 原文快照并取内容指纹 `revision_id`：
   ```bash
   python3 ~/Projects/design-ops/scripts/prd_text.py snapshot <work_item_id> "<prd_source>"
   ```
   输出 `{"revision_id", "path", "previous"}`。
3. 顶层 `"force_all": true` 或该条 `"force_review": true`：直接进入第 3 步。
4. `prd_source` 与 `revision_id` 都没变且已有 `report`：跳过。
5. 已有 `previous` 且不是 force 时，运行 `python3 ~/Projects/design-ops/scripts/prd_text.py diff "<previous>" "<path>"`：
   - `changed == 0`：视为无实质改动，跳过。
   - 否则先判断改动是否影响页面、字段、状态、权限、流程或交互；确认仅改措辞 / 格式 / 后端实现且不影响设计稿时，只更新 `revision_id` 并在 `events.jsonl` 记一条 `prd_minor_change`，不重审。

## 第 3 步：跑预审
用 Skill 工具加载 `prd-review`，以第 2 步拿到的 PRD 全文（本地 `.md` 或快照文件）为输入完整执行，把报告写入 `reports/<work_item_id>-<YYYYMMDD-HHmm>.md`：
- 每次都按当前 `references/checklist.md` 和 `references/output-template.md` 独立检查分档，不沿用旧版结论。
- 状态里有 `review_feedback`（质检退回）时，逐条自查修正。
- 写完后再对照上一版报告补「与上一版相比」，并按第一性原理补一节「## 问题与方案」（参考 `~/Projects/design-ops/templates/ux-principles.md`；此节只给设计师看，不放进产品版文档和 `pm_request`）。

## 第 4 步：生成产品版 Markdown 草稿与看板队列
1. 如果本次有 P0 且与 `state.json` 中的 `pm_p0_requested` 不同：
   - 参照 `~/Projects/design-ops/templates/pm-doc-example.md`，写一份去掉设计内部术语的产品版问题单到 `pm-docs/<work_item_id>-<YYYYMMDD-HHmm>.md`（表格留出「产品结论」列；头部保留「待设计师核对确认」提示）。
   - 同时构造 `pm_request`（最多 6 条 P0 问题，每条含 `short`、`question`、可选 `options` 和 `suggest`）。
2. 用 `python3` 原子写入（先写 `.tmp` 再改名）`outbox/review-<work_item_id>-<YYYYMMDDHHmm>.json`，字段与标准预审结果一致：
   - `kind: "review"`、`id`、`work_item_id`、`req_name`、`reviewed_at`、`prd_updated`
   - `one_liner`、`prd_type`、`light`、`title`、`next_step`、`p0`、`pages`、`pages_summary`、`schedule`、`note`、`counts`、`solution`
   - `links`: `{"meegle": "<tracker_url>", "prd": "<prd_url>", "report_doc": "<report_path>", "pm_doc": "<pm_doc_path>"}`（保留 `meegle` 键名以兼容看板和机器人，看板按 `TRACKER=github` 显示为「GitHub」）
   - `report_path`、`pm`、`pm_request`（无 P0 或 P0 无变化时省略或为 `null`）
   - 若直接从 JSON 生成草稿，也可调用 `python3 ~/Projects/design-ops/scripts/tracker-discover.py render-pm-doc --review <outbox文件> --out <pm-doc路径>`。
3. 提醒：看板上设计师确认后，可复制文字发给产品，或在终端手动执行（由设计师本人触发，本任务绝不执行）：
   `gh issue comment <work_item_id> --repo <github-repo> --body-file <确认后的文件.md>`

## 第 5 步：更新本地周报与状态
1. 把本周变化（新预审、P0 变化、产品答复、小改跳过、`events.jsonl` 里的决策）追加或更新到 `weekly/<YYYY-Www>.md`。
2. 重新读取 `state.json`，仅更新本次处理条目的 `name`、`prd_url`、`revision_id`、`reviewed_at`、`report`、`p0`、`pm_email`、`pm_p0_requested`、`pm_requested_at`、`pm_doc_path`、`prd_type`、`schedule`；清掉已处理的 `force_review` 和 `force_all`。

## 出错处理
`gh` 未登录、仓库无权限或文件读不到时，若 `last_error_date` 不是今天，原子写入 `outbox/error-<YYYYMMDDHHmm>.json`（`{"kind":"error","title":"PRD 预审运行出错","detail":"<脱敏报错>","work_item_ids":[...]}`）并记录 `last_error_date`。

最后用一两句话总结：处理了几条产品答复、候选几条、预审几条、跳过几条、生成产品版草稿几份。
