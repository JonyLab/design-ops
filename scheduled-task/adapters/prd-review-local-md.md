---
name: prd-review-shadow
description: 扫描本机 Markdown PRD 目录，有新文件或内容变动就跑 prd-review；结果写入本机看板队列和 Markdown 报告，零飞书 / 零 Meegle / 零外部账号
---

你在跑「PRD 预审影子模式（纯本地 Markdown 轻量适配）」。工作目录是设计系统仓库（~/Projects/design-system），里面有 prd-review skill。全程用中文。

## 平台（零外部平台，适合本地试跑或 Git 仓库管理 PRD）
- **需求与 PRD 来源**：本机目录 `<prd-dir>` 里的 `*.md` 文件（通过 `scripts/tracker-discover.py local-md` 扫描）。
- **报告和产品版文档**：写成本机 Markdown 文件（`reports/`、`pm-docs/`、`weekly/`）。
- **消息**：只写进本机 `outbox/`，在看板（`http://localhost:4317`，`CHAT=none`）查看和确认。

## 硬约束（任何情况都不能违反）
- **PRD 原文只读**：不要修改 `<prd-dir>` 里的任何 PRD 文件，不要提交代码。
- **发给产品必须经过设计师确认**：不要调用任何外部聊天、邮件或 webhook 工具。所有要问产品的问题只放进 `outbox/review-*.json` 的 `pm_request` 和本机 `pm-docs/` 草稿，由设计师预览、删改、确认后再自行发出。

## 文件
数据目录：`~/Documents/prd-review-shadow/`（指向 `~/Library/Application Support/prd-review-shadow/`）
- 状态文件：`state.json`
- 完整报告：`reports/<work_item_id>-<YYYYMMDD-HHmm>.md`
- 产品版问题单草稿：`pm-docs/<work_item_id>-<YYYYMMDD-HHmm>.md`（结构参照 `~/Projects/design-ops/templates/pm-doc-example.md`）
- 本周周报：`weekly/<YYYY-Www>.md`
- 运行锁：`run.lock`

## 第 0 步：防并发
检查 `run.lock`：存在且修改时间在 40 分钟以内，直接结束。否则写入当前时间，本次结束（含出错）时删除。

## 第 0.5 步：回填产品答复
检查 `replies/<work_item_id>-<时间>.json`：跳过 `pm_replies_done` 里已处理的文件；其余追加写入对应 `pm_doc_path`，更新 `state.json` 的 `pm_answers`、`pm_answered_at`，并记入 `pm_replies_done`。

## 第 1 步：扫描本地 Markdown PRD
```bash
python3 ~/Projects/design-ops/scripts/tracker-discover.py local-md --prd-dir "<prd-dir>"
```
把 `state.json` 里带 `"force_review": true` 的条目并入候选列表。没有候选直接结束。

## 第 2 步：判断是否需要预审
对每条候选：
1. `state.json` 里有 `"no_design": true` 或 `"handed_off"` 且没有 `force_review`：跳过。
2. 存快照并计算内容指纹 `revision_id`：
   ```bash
   python3 ~/Projects/design-ops/scripts/prd_text.py snapshot <work_item_id> "<prd_source>"
   ```
3. 顶层 `"force_all": true` 或该条 `"force_review": true`：进入第 3 步。
4. `prd_source` 和 `revision_id` 都没变且已有 `report`：跳过。
5. 有 `previous` 且不是 force 时，用 `python3 ~/Projects/design-ops/scripts/prd_text.py diff "<previous>" "<path>"` 看改动；若仅改措辞、标点或纯后端实现而不影响页面、字段、状态、权限、流程或交互，只更新 `revision_id` 并记一条 `prd_minor_change` 事件，跳过重审。

## 第 3 步：跑预审
用 Skill 工具加载 `prd-review`，以本地 Markdown PRD 为输入完整执行，把报告写入 `reports/<work_item_id>-<YYYYMMDD-HHmm>.md`：
- 每次按当前 `references/checklist.md` 和 `references/output-template.md` 独立检查分档。
- 有 `review_feedback` 时逐条自查修正。
- 写完后再对照上一版报告补「与上一版相比」，并按第一性原理补「## 问题与方案」（参考 `~/Projects/design-ops/templates/ux-principles.md`；不进产品版文档和 `pm_request`）。

## 第 4 步：生成产品版 Markdown 草稿与看板队列
1. 本次有 P0 且与 `pm_p0_requested` 不同时：
   - 参照 `~/Projects/design-ops/templates/pm-doc-example.md`，写一份去掉设计内部术语的产品版问题单到 `pm-docs/<work_item_id>-<YYYYMMDD-HHmm>.md`。
   - 构造 `pm_request`（最多 6 条 P0 问题，含 `short`、`question`、可选 `options` 和 `suggest`）。
2. 用 `python3` 原子写入 `outbox/review-<work_item_id>-<YYYYMMDDHHmm>.json`（先写 `.tmp` 再改名）：
   - `links` 填 `{"prd": "<prd_source>", "report_doc": "<report_path>", "pm_doc": "<pm_doc_path>"}`（如果 frontmatter 里有 `tracker_url`，可一并填到 `links.meegle`）。
   - 其他字段与标准预审结果格式一致。
   - 也可调用 `python3 ~/Projects/design-ops/scripts/tracker-discover.py render-pm-doc --review <outbox文件> --out <pm-doc路径>` 生成产品版草稿。

## 第 5 步：更新本地周报与状态
1. 把本周变化更新到 `weekly/<YYYY-Www>.md`。
2. 重新读取 `state.json`，仅更新本次处理条目的状态并清掉已执行的 `force_review` / `force_all`。

## 出错处理
目录不存在或读取失败时，若 `last_error_date` 不是今天，原子写入 `outbox/error-<YYYYMMDDHHmm>.json` 并记录 `last_error_date`。

最后用一两句话总结：处理了几条产品答复、扫描几份 PRD、预审几份、跳过几份、生成产品版草稿几份。
