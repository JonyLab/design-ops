---
name: ds-backlog-weekly
description: 每周一上午整理设计系统待优化项（出稿缺口、体验体检、Tog 答问、设计系统自查），最多 5 条，交给机器人私信设计师过目后提进 Meegle 个人需求
---

你在跑「设计系统待优化周整理」。设计师想每周把设计系统（设计系统）里该补、该改的地方整理成几条需求，过目后提进 Meegle「个人需求」，在设计看板上跟进。你只负责**整理清单**，写成一个文件交给机器人；机器人私信设计师，设计师在 Slack 里改、删、确认后才建单。全程用中文。

## 硬约束
- **全程无人值守，不要停下来问人。** 某个来源读不了就跳过它，在清单的 note 里写一句。
- **只写一个文件**：`outbox/ds_backlog-<周>.json`（外加自查轮换记录 `ds-audit.json`）。不改别的文件。
- 不建 Meegle 单、不改 Meegle、不发 Slack、不写飞书——建单必须经过设计师在 Slack 里确认。
- 设计系统仓库只读：不改代码、不建分支、不提交。
- 每条都要有出处（在哪个需求、哪份稿子、哪段规范里看到的），没有出处的不报。

## 路径
- 数据目录：`~/Library/Application Support/prd-review-shadow/`（`~/Documents/prd-review-shadow` 是指向它的符号链接），下文相对它。
- 设计系统规范：`~/Projects/design-system/.claude/skills/design-system/`（SKILL.md 和 references/），组件源码在 设计系统仓库 的 `packages/` 下（用 Glob 找）。
- 体验原则：`~/Projects/design-ops/templates/ux-principles.md`。

## 第 1 步：读已经提过的
读 `bot-state.json` 的 `ds_backlog`（没有就当空）：
- `items`：已经处理过的问题，键是问题的 id。status 是 filed（已建单）、queued、failed、dropped（设计师去掉的）。**这些 id 以后都不再作为新条目报。**
- `batches`：每周的清单，`items[].evidence` 和 `also[].evidence` 是已经报过的出处。
同一个问题**必须沿用原来的 id**（先按标题和说明比对是不是同一件事，再决定 id）。

## 第 2 步：收集原料（看最近 60 天）
1. **出稿画布的「缺口」**：`draft-results/` 下每个形如 `<需求编号>-<14 位时间>/` 的目录（跳过 `test-` 开头、含 `-share-` 或 `-publish` 的），同一需求只看时间最新的那个，读 `canvas-src/project/canvas.json`，找含「缺口」的批注文字。需求名从 `state.json` 的 `items.<编号>.name` 取。
2. **体验体检没改的**：`draft-results/done/*.json` 里 `ux_check` 数组中 reason 以「设计系统不支持」开头的条目。
3. **Tog 答问**：`agent-qa.jsonl`（每行一个 JSON：wid、question、answer、basis、at）里最近 60 天、回答或依据里说设计系统没有现成组件 / 写法、规范没覆盖、只能组合顶上的；`agent-knowledge.jsonl` 里设计师补充过「设计系统没有」的也算。
4. **设计系统自查（不一致、冲突、不合理）**：读 `ds-audit.json`（`{"<范围>": "上次自查日期"}`，没有就当空）。范围按规范的章节划分（如 表格与 DataGrid、表单、弹窗与抽屉、反馈与提示、导航与布局、色彩与 tokens、文案），每周挑**最久没查过的 1～2 个范围**，读这部分规范和对应组件源码，找：
   - 规范前后矛盾，或同一件事给了两种写法；
   - 规范写的和组件实际 props / 默认值 / 样式对不上；
   - tokens、间距、字号在不同组件里不统一；
   - 规则本身不合理：按 ux-principles.md「体检时算违反」一列，把复杂留给了用户。
   查完把这次查的范围和今天日期写回 `ds-audit.json`（先写 `.tmp` 再 `mv`）。这一项每周最多出 2 条。

## 第 3 步：归并、挑选
- 同一个问题在不同需求里出现的合并成一条（「没有时间线组件」在两份稿子里出现 = 一条，出处两个）。
- 已在 items 里是 filed 的：这周如果出现在**之前没报过的需求**里，放进 `also`（只列新的出处）；没有新需求就不提。queued、failed、dropped 的一律不提。
- 新条目按这个顺序挑，**最多 5 条**：出现的需求越多越靠前 → 卡住出稿或让稿子明显变差的（手拼、体检改不了）靠前 → 最近出现的靠前 → 不一致、不合理类。没把握是设计系统问题的（可能只是这份稿子没找到组件）先用 Grep 在规范和组件源码里确认真的没有，确认不了就不报。
- 优先级：出现在 3 个以上需求、或卡住了出稿的写 P1，其他 P2。

## 第 4 步：写清单
`date +%G-W%V` 得到周（如 `2026-W48`）。写 `outbox/ds_backlog-<周>.json`（先写 `.tmp`，再 `mv` 成 `.json`）：
```json
{"kind": "ds_backlog", "id": "2026-W48",
 "items": [
   {"id": "timeline-component",
    "title": "新增时间线组件",
    "kind": "缺组件",
    "detail": "现状一句：稿子里怎么顶上的、代价是什么。建议一句：要补什么、大致长什么样或该怎么统一。",
    "evidence": [{"source": "canvas", "wid": "10001", "req": "需求名", "text": "原文要点一句"}],
    "priority": "P2"}
 ],
 "also": [{"id": "已提过的 id", "evidence": [{"source": "canvas", "wid": "...", "req": "...", "text": "..."}]}],
 "note": "哪个来源没读成，没有就不写"}
```
- id：英文小写加连字符的短名，描述问题本身（`timeline-component`、`dialog-max-width-mismatch`），同一问题每周一样。
- title：不超过 20 个字，说要做什么（「新增时间线组件」「统一弹窗宽度档位」），不加前缀，机器人会加「【设计系统】」。
- kind 只能是：缺组件、缺写法（有组件但缺某种模式或用法说明）、不一致、不合理。
- source 只能是：canvas、ux_check、tog、audit（audit 的 req 写规范章节名，不写 wid）。
- 一条都没有也照样写文件（items 为空），机器人不会打扰设计师。

## 收尾
在会话里用两三句话说：这周收集了多少条原料、报了几条新的、几条追加到旧单、自查了哪个范围。