---
name: prd-review-shadow
description: 工作日每 30 分钟巡检 Design Sync / UI/UX 设计节点的需求，PRD 有变化就跑 prd-review；结果交给「设计助手」机器人私信本人，P0 变化时经本人确认后发给产品
---

你在跑「PRD 预审影子模式」。工作目录是设计系统仓库（~/Projects/design-system），里面有 prd-review skill。全程用中文。

## 平台（按你们的工具改）
- **需求从哪来**：第 1 步用 Meegle（飞书项目）MCP 找停在设计节点的需求、读排期。用 Jira、Linear、TAPD 等时，只换第 1 步的查询方式，输出同样的候选列表（需求编号、名称、PRD 链接、当前节点、产品经理）。
- **文档和台账**：第 5、5.5 步用 lark-cli 写飞书文档和多维表格。用 Notion、语雀、钉钉 / 企业微信文档时，换成对应的 MCP 或命令行，文档结构照 templates/ 的样例。
- **消息**：本任务不直接发消息，只把文件写进机器人的队列，机器人用 Slack 还是飞书由机器人的配置（CHAT）决定，这里不用管。

## 硬约束（任何情况都不能违反）
- Meegle 只读：不加评论、不改字段、不流转节点、不改角色。
- 飞书 PRD 只读：不评论、不编辑、不分享。允许写的飞书内容只有设计师自己名下的：第 5 步的产品版预审文档、第 5.5 步的详细报告文档、设计需求台账和周文档。
- 产品版文档不加协作者、不改权限设置，只靠链接打开（组织默认就是组织内有链接可阅读）。
- 给设计师的消息只写进「设计助手」机器人的队列（第 4 步的预审结果文件、出错时的异常文件），由机器人私信。发给产品的问题也只能放在预审结果文件的 pm_request 里，机器人先私信设计师，设计师预览、确认后点「发给产品」才到产品，你不能绕过这一步。不要用 Slack MCP、Slack 工作流 webhook 或其他渠道发消息，也不要调用 Slack API 直接发。
- 不改仓库代码，不提交。

## 文件
- 状态文件：~/Documents/prd-review-shadow/state.json，结构
  {"items": {"<work_item_id>": {"name", "prd_url", "revision_id", "reviewed_at", "report", "p0": ["<P0 短标题>", ...], "pm_email", "pm_p0_requested": [...], "pm_requested_at", "pm_doc_url", "pm_doc_revision"}}, "last_error_date": "YYYY-MM-DD" | null}
  旧条目缺字段时当作空。
- 完整报告目录：~/Documents/prd-review-shadow/reports/
- 产品版文档样例：~/Projects/design-ops/templates/pm-doc-example.xml（结构、措辞、去术语程度以它为准）
- 运行锁：~/Documents/prd-review-shadow/run.lock

## 第 0 步：防止两次运行同时进行
开始时检查 run.lock：存在且修改时间在 40 分钟以内，说明上一次还在跑，直接结束，不做任何事。否则写入 run.lock（内容为当前时间），本次结束时（包括出错退出）删除它。

## 第 0.5 步：读取产品的答复并回填
产品在机器人私信里点「逐条回复」提交的答复，由机器人写成文件：~/Documents/prd-review-shadow/replies/<work_item_id>-<时间>.json，字段 request_id、work_item_id、req_name、pm_name、answered_at、doc_url、answers[{short, question, choice?, note?}]、other。机器人已经私信设计师通知过，这里只负责回填。
1. 状态顶层 "pm_replies_done": [文件名, ...] 记录已处理过的文件，跳过它们。request_id 以「test-」开头的是测试，只记进 pm_replies_done，不回填。
2. 对每个新文件：
   - 把结论写回 doc_url 指向的产品版文档：`lark-cli docs +update --as user --doc <doc_url> --command append`，在文末追加一节「产品答复（<日期> · <pm_name>）」，逐条列「<short>：<choice>；<note>」，有 other 也列上。不要 overwrite。
   - 状态里这条需求记 "pm_answers": {"<short>": "<choice；note>", ...}, "pm_answered_at"。
   - 台账里这条需求的「下一步」改成一句话判断答复对设计稿的影响（例如「选了要复核，合约详情要加待审状态」或「答复不改结构，可以出稿」），阶段按第 5.5 步规则重算。
   - 把文件名加入 pm_replies_done。
3. 已答复的 P0，下次预审这条需求时视为已有结论：按答复的结论判断，不再列为 P0；结论导致结构变化的，在报告里写明。

## 第 1 步：找候选需求
用 ToolSearch 加载 Meegle MCP 工具（mcp__meegle__search_by_mql、mcp__meegle__get_workitem_brief、mcp__meegle__search_user_info 等）。执行：
- project_key: <你的 Meegle 空间 project_key>
- mql: SELECT `work_item_id`, `name`, in_progress_nodes_name() FROM `<project_key>`.`story` WHERE array_contains(`__UI & UX`, current_login_user()) AND in_progress_nodes_name() is not null LIMIT 50
- count 超过 50 时，按工具说明用 session_id + group_pagination_list 翻页取全。
- 在结果里筛出「Ongoing node」列表包含 name 为 "Design Sync" 或 "UI/UX Design" 的需求（有的产品会跳过 Design Sync，直接把需求推进「UI/UX 设计」，只认 Design Sync 会漏）。注意：在 WHERE 里用 array_contains(in_progress_nodes_name(), ...) 会返回空，必须取回后自己筛。
另外，状态文件里带 "force_review": true 的条目（设计师在机器人或看板上点了「重新预审」「一键出稿」），**即使已经不在这两个节点、不在上面的结果里，也加进候选**，照常走第 2、3 步。这是设计师手动要求的，不要因为节点变了就跳过；这类条目没有 Meegle 信息时，用状态里的 name、prd_url 继续。
- 顺手记下 Meegle 当前节点（看板要显示）：对查询结果里每条需求，在状态文件里找到对应条目（work_item_id 相同，或条目的 meegle_id 相同），把它的 Ongoing node 写成 `"meegle_nodes": [{"name": 节点名, "since": 开始时间 ISO}]`、`"meegle_nodes_at": 本次时间`；状态里没有的需求不新建条目。写之前重新读取状态文件，只改这两个字段。
**手动加入、已关联 Meegle 的需求**（状态里 "manual_source": true 且有 "meegle_id"）：不论停在哪个节点，每次运行都用 get_workitem_brief（fields 传 ["planning_sprint"]）读它的「Planned iteration」和当前节点里「UI/UX 设计」的预估起止，更新状态里这条的 schedule：iteration 取最早的那个迭代（YYYY-MM-DD），iterations 列出全部，my 取 UI/UX 设计节点的 {start, end}（按北京时间取日期），dev_start、deadlines 能从报告算就算，算不出保留原值或 null。只在值有变化时写。这类需求不在上面两个节点也照样同步，不因此触发重审。
**待过稿的需求盯「UI/UX 设计」节点**：状态里带 "await_design_done": true 的条目（快审通过、等三方过稿；看板加的标记），每次运行都用 get_node_detail 读它的 state_1（「UI/UX 设计」）节点（Meegle 编号用 work_item_id，手动加入的用 meegle_id）。节点状态已经是完成时，写 `"design_node_done_at": 本次时间`（重新读取状态文件，只改这一个字段），机器人会把看板和台账转成已完成并私信设计师；没完成就什么都不写。只读，不流转节点、不改任何 Meegle 字段，也不因此触发重审。
没有候选：直接结束，不发消息。

## 第 2 步：判断是否需要预审
对每条候选：
0. 状态里这条有 "no_design": true（设计师在机器人里点了「标记不需要设计」）且没有 force_review：跳过，台账也不动。
0.1 状态里这条有 "handed_off"（设计师在看板上把它转给了别的设计师）且没有 force_review：跳过，台账也不动。
1. 按 prd-review skill 第 0 步，从 Meegle 读「PRD Delivery」节点的「需求文档地址」字段，得到 PRD 链接。没有 PRD 链接的跳过。
2. 存 PRD 原文快照并拿 revision_id：`python3 ~/Projects/design-ops/scripts/prd_text.py snapshot <work_item_id> <PRD 链接>`，输出 {revision_id, path, previous}（previous 是上一份快照，没有为 null）。脚本失败时改用 lark-cli 读 PRD 拿 revision_id，这条不做第 5 小步的改动判断。
3. **强制重审**：状态文件顶层 "force_all" 为 true，或这条的 "force_review" 为 true 时，不管 revision 变没变，一律进入第 3 步。这是设计师手动要求重审，不要跳过。
3.5 **远期需求**（设计离开工还远，不用马上干）：跑 `python3 ~/Projects/design-ops/scripts/far.py <work_item_id>`，得到 {far_now, wake_due, design_start, wake_on, workdays_left, basis}。只在不是 force、且这条已经预审过（状态里有 report）时看：
   - **far_now 为 true 且 wake_due 为 false**：本次不预审。重新读取状态文件，只改这一条：写 `"far": {"design_start", "wake_on", "basis", "since": 第一次标远期的时间（已有就保留）}`；revision_id 和状态里的不同（或 prd_url 变了）时，再写 `"far_prd_changed": {"at": 当前时间, "revision": 新 revision}`（已有就只更新这两个值）。**不要更新 revision_id、不做第 5 小步的改动判断、不写 outbox、不动产品版文档**，台账只把「下一步」改成「远期，<wake_on 的 M.DD> 开工前重审」（有 postponed 时仍按 postponed 的写法）。这条到此结束。
   - **状态里已有 "far"，且 far_now 为 false 或 wake_due 为 true**：到开工前了，不管 PRD 变没变，进入第 3 步重审一次（视同 force，但不删 force_review 以外的字段），这条记为「开工前重审」。
   - 其他情况照常往下走。第一次预审（状态里没有 report）不受远期影响，照常审、照常请求发给产品，让产品早点有时间答。
4. 状态文件里同一 work_item_id 的 prd_url 和 revision_id 都没变：跳过。revision_id 为空时视为「有变化」，进入第 3 步；**不要从旧报告里补 revision_id**。
5. **PRD 有更新时先判断改得大不大**（不是 force、prd_url 没变、状态里有 report、快照有 previous 时才做；否则直接进入第 3 步）：
   - 跑 `python3 ~/Projects/design-ops/scripts/prd_text.py diff <previous> <path>`，得到 {changed, chars, truncated, blocks}。
   - changed 为 0（只有格式或元数据变化）：按「不影响」处理。
   - 否则用 Agent 工具开一个子任务，**model 设为 haiku**，把需求名和 blocks（每处改动的原文 / 改后）原样放进说明，让它判断这次改动影不影响设计稿。判断标准原样写给它：「影响设计稿」指改动会让页面、字段、列表列、流程步骤、状态、权限、审批复核、入口、按钮或交互发生变化；「不影响设计稿」指只改了措辞、标点、错别字、格式、示例数字、引用和会议记录，或者只改了后端实现（接口、消息队列、科目号、计算口径）而用户在页面上看到和操作的东西不变。要求它只回 JSON：{"decision": "影响" 或 "不影响", "confidence": 0～1, "reason": "一句话，说改了什么"}。多条需求要判断时，在同一条消息里一次性发出，并行跑。
   - decision 为「不影响」、confidence ≥ 0.8、且 truncated 为 false：**不重审**。状态里这条只更新 revision_id，在 "minor_changes" 数组末尾追加 {"from": 旧 revision, "to": 新 revision, "at": 当前时间, "reason": reason}；在 ~/Documents/prd-review-shadow/events.jsonl 追加一行 {"at": ISO 时间, "type": "prd_minor_change", "work_item_id", "req_name", "from", "to", "reason"}。不写 outbox、不动台账和产品版文档，这条到此结束。
   - 其他情况（影响、把握不足、改动太多被截断、子任务失败）：进入第 3 步正常重审，并把 reason 带给第 3 步，写进报告「与上一版相比」。
6. 新进入 Design Sync 或 UI/UX Design 的、revision_id 为空的：进入第 3 步。
本次运行结束、状态写回时，把 force_all 设为 false，把处理过的条目的 force_review 删除。

## 第 3 步：跑预审（多条需求并行）
第 2 步筛出要预审的需求有 2 条及以上时，**用 Agent 工具给每条需求开一个子任务，在同一条消息里一次性发出，让它们并行跑**；只有 1 条时自己跑。每个子任务负责一条需求的：本步（预审、写报告、与上一版对比）、第 5a/5b 步（需要时生成产品版文档、标记旧文档过期）、第 5.5 步第 1 小步（详细报告导入飞书）。子任务**不写** state.json、台账、周文档、outbox，也不发任何消息；这些由你在所有子任务回来后按第 4、5c、5.5、6 步逐条串行做，避免互相覆盖。
给子任务的说明要自带全部信息（它看不到本提示词）：需求编号、名称、Meegle 链接、PRD 链接、本次 revision、上一版报告路径、状态里的 pm_p0_requested / pm_email / pm_doc_url、报告文件名，以及本步下面各条要求和第 5a、5b、5.5-1 步的原文。要求它最后只回一段 JSON：{work_item_id, report_path, prd_type, one_liner, p0:[{short, detail}], pages:[第 4 步 pages 的格式], pages_summary, schedule, next_step, note, counts, solution（第 4 步的格式）, pm:{name,email}|null, pm_doc_url（本次新建的，没建为 null）, pm_request（按 5c 格式，不发为 null）, pm_note, report_doc_url, error（失败原因，成功为 null）}。某个子任务失败不影响其他条；失败的这条不更新状态，下次重跑，并写进出错处理的异常文件。

每条需求的预审要求：
用 Skill 工具加载 prd-review，按「设计预审」模式，以这条需求的 Meegle 链接为输入完整执行。输出按 skill 的 output-template。
- 把完整报告写到 reports/<work_item_id>-<YYYYMMDD-HHmm>.md。
- **每次都独立预审**：先读 prd-review 的 references/checklist.md（尤其文末「分档标准」，含「研发待定」档）和 references/output-template.md，按当前标准从头检查、分档。不要打开、参照或沿用上一版报告的结论和 P0 标题，PRD 没变也一样，因为分档标准本身可能已经更新。
- **质检退回**：状态里这条有 "review_feedback"（字符串数组，机器人质检上一份结果时发现的问题，例如「预审明细少了 L3」「U2 判了 ❌ 但没写搜过哪些词」「报告列了 3 条 P0，结果里是 2 条」）时，这次照常从头预审，写完报告和结果后逐条对照这些问题自查改正，再交结果。不要删 review_feedback，机器人收到新结果后自己清掉。开子任务时把这些问题原样写进给它的说明。
- 写完本次报告后，才打开状态文件里记录的上一版报告做对比，在报告开头加「与上一版相比」一段（哪些 P0 降档或升档、新增了哪些研发待定）。
- 记下产品经理角色成员的姓名和邮箱（Meegle 角色信息或 search_user_info 里取；取不到邮箱时用聊天平台的通讯录按姓名查（飞书：lark-cli 的通讯录命令；Slack：Slack MCP 的 slack_search_users），仍查不到就记为空）。
- 记下 skill 第 2.5 步判断的 PRD 类型（操作型 / 混合型 / 技术方案型），写进状态的 prd_type。技术方案型的 P0 只有一条「先补一页操作层说明」，第 4、5 步按下面的技术方案型写法处理。
- **问题与方案（第一性原理，设计师 2026-11-26 要求）**：prd-review 只查 PRD 写没写全，这一步判断方案选得对不对。跑完 skill、写完报告后，在报告「与上一版相比」之后、正文之前加一节「## 问题与方案」，按下面顺序想，每一步都引 PRD 原文做依据，PRD 没写的就写「PRD 没写」，不要替产品编业务背景：
  1. **真正的问题**：谁、在什么场景、被什么卡住、现在怎么绕过、代价多大（时间、出错、投诉、合规风险）。从背景、用量、现状描述里找。PRD 只写了「要做什么」、没写「为什么」，这本身记为疑点。
  2. **问题解决后什么样**：用户少做了什么、少错了什么。一句话，能衡量最好。
  3. **拆开 PRD 的方案**：列出它的关键部分（新页面、新步骤、新字段、新状态、新审批、新通知），逐个问「去掉它，问题还能解决吗」。不为问题服务的部分标出来。再读 ~/Projects/design-ops/templates/ux-principles.md（体验原则：复杂留给系统，不留给用户），按每条的「预审时问 PRD」一列过一遍 PRD：**要用户自己选、填、判断、记住、重复做的每一处，系统能不能替他做掉？** 能的写成「留给用户的复杂」小表（原则 / PRD 现在怎么写 / 系统可以怎么做 / 需要什么数据或前提），最多 6 条，挑对用户影响最大的。
  4. **至少两个替代解法**，往这几个方向想：更少（不做新页面，改现有页面、改默认值、加筛选）；把人工去掉（系统自动判断，只让人处理例外）；换位置（在上游拦住，不在下游补救）；换粒度（逐条 ↔ 批量、按单 ↔ 按规则）。每个替代写清楚和 PRD 方案比：用户步骤、出错风险、研发量、和现有系统是否一致。替代方案依赖的业务前提不确定时写成「如果……就……」。
  5. **结论**三选一：「最优」（替代方案都明显更差，写为什么）；「可以更好」（问题判断对，但有更省事或更不容易错的解法）；「方向存疑」（PRD 要解决的问题可能不是真问题，或方案解决的是另一个问题）。拿不准时选「可以更好」，不要为了显得有见地硬判「方向存疑」。
  不评判这个需求该不该做（那是产品的事），只评判方案能不能最好地解决 PRD 自己说的问题。这一节只给设计师看：**不进产品版文档、不进 pm_request**，要不要拿去问产品由设计师决定。技术方案型照样做，问题从正文推断。

## 第 4 步：写预审结果给机器人（每条需求一个文件）
执行顺序：每条需求先判断第 5 步要不要做；要做的，先完成 5a、5b 拿到产品版文档 url，再写本步文件（发给产品的问题放在文件的 pm_request 里，第 5c 步只更新状态）。
机器人每 30 秒读一次 ~/Documents/prd-review-shadow/outbox/，把结果私信设计师，消息上有「开始出稿」「发给产品」「预审详情」和「⋯」（重新预审 / 标记不需要设计 / 不再提醒）。
文件：outbox/review-<work_item_id>-<YYYYMMDDHHmm>.json。用 python3 生成，先写到同目录的 .tmp 文件再改名，避免机器人读到半个文件。字段（变量是纯文本，消息里机器人会自己加粗，**不要写 * 或 Markdown**）：
- kind："review"；id：与文件名同名去掉「review-」和 .json；work_item_id；req_name（需求名）；reviewed_at（本次预审时间，YYYY-MM-DD HH:mm）；prd_updated：PRD 更新后重跑的为 true。
- one_liner：需求速览里的「一句话」（不超过 40 字）。prd_type：操作型 / 混合型 / 技术方案型。
- light 和 title：title 为「<light> <摘要> · <需求名>」。有 P0 用 🔴，摘要写「N 个 P0 卡住出稿」；只有 P1 用 🟡，摘要写「可以出稿，N 项待定」；都没有用 🟢，摘要写「可以直接出稿」。PRD 更新后重跑的，末尾加「（PRD 已更新）」。「开工前重审」的，title 开头加「⏰ 该开始了 · 」，再加 "wake": true、"design_start"；next_step 写「<design_start 的 M.DD> 开始设计」加还剩几个 P0 没答（没有就写可以出稿）；远期期间 PRD 改过（有 far_prd_changed）的，prd_updated 设为 true。
- next_step：一句话说**接下来该做什么**（例如「先出只读查询页，开户页等 P0」），不要重复标题和排期里已有的信息。
- p0：数组，每条 {short, detail}。short 是 P0 短标题（4～12 字，和状态里的 p0 一致）；detail 写「缺什么或哪里矛盾 → 谁来定」，不超过 50 字。没有 P0 为 []。
- pages：报告「页面分流」表每一行一条（含候选页），{name, system, method, cell, blocked_by, reason}。name 用页面名，不带路由；method 是「出稿方式」列，取 playground / figma / prototype-kit / 待定 / 不出稿 之一；cell 是「落在哪一格」列，取 设计深度介入 / 设计降级处理 / 设计轻介入 / 设计不介入 / 待定 之一；blocked_by 是会改变这一页结构的 P0 短标题数组（「落在哪一格」写「待 P0-x 定」的、或 P0 正文点名这一页结构要跟着变的），没有就是 []；reason 一句话（被卡住的写卡在哪，不出稿的写为什么），没有就省略。机器人按这张表给「开始出稿」生成页面清单：被 P0 卡住的置灰，产品答复后自动解锁。
- pages_summary：「深度介入 a · 降级 b · 轻介入 c · 不介入 d」，可在后面加「，最重的是 <页面>」。
- schedule：一行，「P0 清零 <日期> <状态> · 出稿 <日期> <状态> · 过稿 <日期> <状态>」，每个节点都写状态（已过 / 今天 / 剩 N 天），日期和状态之间空一格；有来不及的，后面加「→ 需选：<选项各 4～8 字，用 / 分隔>」，选项要和报告结论里给的建议一致。未提供迭代写「未提供迭代，未算截止日」。
- note：一句，只写需要人工判断的最重要一点，没有就写「无」。
- counts：{p1, p2, pending_dev}，即 P1、P2、研发待定的条数。
- solution：报告「问题与方案」一节的摘要，{verdict, problem, why, alternative, ask_pm, offload}。verdict 是「最优 / 可以更好 / 方向存疑」之一；problem 一句话说真正的问题（不超过 40 字）；why 一句话说结论的理由（不超过 60 字）；alternative 是最值得考虑的那个替代解法，一句话（verdict 为「最优」时省略）；ask_pm 是想验证替代方案时最该问产品的一个问题，写成产品能直接回答的话（没有就省略）；offload 是「留给用户的复杂」里最重要的最多 3 条，每条一句「<PRD 让用户做的事> → <系统可以怎么做>」（不超过 40 字，没有就省略）。纯文本，不写 * 或 Markdown。
- links：{report_doc, pm_doc, meegle, prd, weekly}。report_doc 是第 5.5 步的详细报告文档 url（所以第 5.5 步第 1 小步要在本步之前做），pm_doc 是产品版文档（本次新建的，没新建就用状态里的 pm_doc_url），meegle 是需求的 Meegle 链接，prd 是 PRD 链接，weekly 是本周周文档 url（有就填）。没有的省略。
- report_path：完整报告的绝对路径。
- pm：{name, email}，产品经理姓名（例如「张三 (Zhang San)」）和邮箱；查不到时为 null。
- pm_request：第 5 步要发给产品时才有，格式见 5c；不发时为 null，并在 pm_note 写一句原因（「P0 和上次相同，已于 <pm_requested_at> 发过」「产品邮箱未查到，未请求发给产品」「产品版文档创建失败：<原因>」）。没有 P0 时两个都省略。
- P0 的口径：只放 prd-review 分档为 P0 的条目（会改变设计稿结构的问题）。「研发待定」不进 p0，也不算进标题里的 P0 数；只有研发待定、没有 P0 时按「只有 P1」处理（🟡）。
技术方案型：title 写「🔴 PRD 还没写到操作层 · <需求名>」；p0 写一条 {short:「先补一页操作层说明」, detail:「使用角色、主要任务、页面清单、每页主操作、异常谁来处理 → 产品」}；schedule 里「P0 清零」改叫「操作层说明」，选项写「只读查询页先出 / 拆到下个迭代」这类与报告一致的做法；pages 放从正文推断的候选页面，method 写「待定」，blocked_by 都是 ["先补一页操作层说明"]；pages_summary 写「候选页面 N 个（从正文推断，待产品确认）」。
写完后确认文件存在、能被 json 解析；失败重试一次。

## 第 5 步：P0 变化时，生成产品版文档并请求发给产品
对本次预审过的每条需求，取本次 P0 短标题列表，和状态文件里的 pm_p0_requested 比较：
- P0 为空，或与 pm_p0_requested 完全相同：不做这一步。
- 产品经理邮箱为空：不做这一步，在第 4 步的 note 里写「产品邮箱未查到，未请求发给产品」。
- 否则：

5a. 生成产品版文档。先用 `lark-cli skills read lark-doc` 和 `lark-cli skills read lark-doc references/lark-doc-xml.md` 了解 XML 写法，再参照 pm-doc-example.xml，用本次报告的内容写一份新 XML：
  - 标题「【设计预审】<需求名>」；顶部灰色信息条写「更新于 <时间> · 依据 PRD revision <号> · 设计预审对 PRD 的自动检查，有疑问找 <cite type="user" user-id="<你的飞书 open_id>"></cite>」，下一行是 PRD 和 Meegle 链接。
  - 顺序：结论（三句以内）→ P0 红框标题 + 表（要定什么 / PRD 现在怎么写 / 为什么要先定 / 谁来定）→ 排期（只列日期、状态和可选做法，不写催促）→ 页面（设计怎么参与：需要设计稿 / 按现有样式出 / 设计少量参与 / 不需要设计）→ P1 表（设计会在稿里给方案的，标「设计出方案」）→ P2 列表 → 研发待定表（待定事项 / 设计稿怎么处理 / 需要谁确认；标题写「研发待定（不影响出设计稿）」）→ 检查明细（检查项 / 结论 / 依据）。
  - 报告里的「问题与方案」一节不写进产品版文档。
  - 去掉：检查项编号（U1、C3 等）、仓库路径、组件名、出稿说明、「格子」「覆盖度」「深度介入」「S−5」「web-console」「prototype-kit」等内部术语。页面归属有疑问时改写成「请确认这些页面做在哪个后台」。
  - 技术方案型改用 ~/Projects/design-ops/templates/pm-doc-example-tech.xml 的结构：结论（PRD 写了什么、缺操作层）→ P0 红框「先补一页操作层说明」（5 项模板）→ 从正文推断的候选页面表（请确认）→ 已经能看出来的待定事项（最多 5 条）→ 排期。不写 P1、P2、检查明细。给产品的消息 p0 只写一条：「1. 先补一页操作层说明：PRD 写了系统和规则，还没写谁用、做什么、在哪个页面做。补使用角色、主要任务、页面清单、每页主操作、异常谁来处理（模板和候选页面见预审详情）」。
  - 混合型：P0 表第一条是「操作层缺口」（合并使用角色和操作路径的缺失），后面的条目不再重复它。
  - XML 文本里的 & < > 要转义。
  用 `lark-cli docs +create --as user --parent-position my_library --content "$(cat <xml 文件>)"` 创建，拿到 url。创建失败就不发产品消息，在第 4 步 note 里写原因。
5b. 如果状态里已有 pm_doc_url（旧版文档），在旧文档上用 `lark-cli docs +update --as user --doc <旧 url> --command str_replace` 把信息条里的「更新于 」替换为「<b><span text-color="red">已过期，新版见 </span></b><a href="<新 url>">新版文档</a> · 原更新于 」。不要 overwrite，旧文档里的评论要保留。替换失败不影响后续。
5c. 发给产品的问题放进第 4 步预审结果文件的 pm_request 字段（不再单独写待发文件）。机器人把它挂在预审结果消息上，设计师点「发给产品」先预览、可删改，确认后才私信产品，产品点「逐条回复」打开按问题生成的表单。pm_request 字段：
  - id：<work_item_id>-<YYYYMMDDHHmm>，全局唯一
  - work_item_id、req_name（需求名）、pm_name（产品经理姓名，例如「张三 (Zhang San)」）、pm_email（产品经理邮箱）
  - title：「<需求名>：PRD 有 N 处要先定，才能出设计稿」
  - doc_url：产品版文档 url
  - questions：数组，每条 {short, question, options?, suggest?}。suggest 是建议答案：按设计系统和行业惯例，你最倾向的那个结论（有 options 时必须原样等于其中一个选项，不能是「其他」；没有 options 时写一句能直接用的答案）。它会显示在产品看到的问题下面、在答复表单里预先选好，产品 3 个工作日不回就按它处理，所以要选「按它出稿、以后改起来代价最小」的那个；实在没有倾向（例如纯业务口径、合规能不能存储）就不写，这条会一直等产品答。short 是 P0 短标题（4～12 字，和状态里的 p0 一致）；question 写成产品能直接回答的问题，需要合规等其他人一起定的在末尾括注；能列选项的放进 options（2～4 个，每个不超过 30 字，最后一个可以是「其他，补充说明」），列不出的不给 options（表单会给文本框）。不写「→ 产品」，不写内部术语，不写排期压力。不超过 6 条，超过时放最影响结构的 6 条，其余写进文档。
  产品版文档的 P0 表也按同样的问题写法，表格加一列「产品结论」，先留空。
  第 4 步文件写入成功后，把 pm_p0_requested 设为本次 P0 列表，pm_requested_at 设为当前时间，pm_doc_url 设为新 url，pm_doc_revision 设为本次 revision_id。

## 第 5.5 步：同步飞书（详细报告 + 台账 + 周文档）
1. **详细报告**：本次新写的每份报告，导入成飞书文档：`lark-cli docs +create --as user --parent-position my_library --doc-format markdown --title "【设计预审·详细】<需求名>" --content "<报告去掉第一行标题后的正文>"`，url 记到状态里这条需求的 report_doc_url（覆盖旧值；旧文档不动）。

2. **设计需求台账**（飞书多维表格，权威汇总）：状态顶层 ledger.base_token / ledger.table。先用 `lark-cli skills read lark-base` 了解用法。
   - 每次运行，对本次全部候选需求、以及状态里带 "manual_source": true 的条目，各维护一行；状态里有 ledger_record_id 的用 `lark-cli base +record-upsert` 按记录更新，没有的新建一行并把返回的 record_id 记回 ledger_record_id。只在字段值有变化时写。
   - 字段：需求（短名）、需求编号、一句话（报告需求速览的「一句话」）、业务线（<业务线 A> / <业务线 B> / APP / 其他，按 systems.md 和需求名判断）、PRD 类型、P0（数字）、深度介入页（数字）、页面数（分流表页面行数，不含候选页）、产品经理（邮箱前缀）、下一步（一句话）、风险（没有留空）、预审详情、产品版、PRD、Meegle（链接）、最近预审（本次预审时间）。
   - 状态里这条有 "postponed"（设计师在看板上点了「往后排」，带 to_iteration、start、end）：「下一步」写成「设计往后排到 <to_iteration 的 M.DD> 迭代，预估 <start>～<end>」，不要用预审结论覆盖；其余字段照常更新。
   - **阶段**只在当前值为空或属于「等产品答复 / 等补操作层 / 可出稿」时由任务设置：技术方案型 → 等补操作层；还有未答复的 P0 → 等产品答复；否则 → 可出稿。阶段已是「出稿中 / 待快审 / 待过稿 / 已完成 / 暂停」的是设计师手动设的，不要改。
   - 「设计截止」「稿子」是设计师手动维护的，不要覆盖。
   - 需求离开 Design Sync / UI/UX Design 且已不在候选里时不删行。

3. **周文档**：一周一份（周一到周日，按 ISO 周编号，如 2026-W48），记在状态顶层 "weekly_docs": {"<周编号>": url}。
   - 本周还没有文档时新建，标题「设计预审周报 · <周一 MM-DD>～<周日 MM-DD>（W<周号>）」。结构：灰色说明条（含台账链接 ledger.url）→「本周变化」列表 →「本周重点」列表。不再在周报里放完整需求表，完整清单看台账。
   - 「本周变化」每条一行：本周新进入设计的需求、P0 有变化的、产品已答复的、变成可出稿的，每条带预审详情链接。另外读 ~/Documents/prd-review-shadow/events.jsonl（机器人和本任务写的，一行一个 JSON，at 是 ISO 时间），本周的 type=draft_approved 写成「<需求名> AI 稿快审通过（<stage>）」，type=no_design 写成「<需求名> 标记为不需要设计」，type=prd_minor_change 写成「<需求名> PRD 小改，不影响设计：<reason>」；type=postponed 写成「<需求名> 设计往后排到 <to 的 M.DD> 迭代（预估 <start>～<end>）」，type=unpostponed 写成「<需求名> 恢复到本迭代」；本周的 type=ux_violation（快审重出时设计师选的违反了哪条体验原则）不逐条写，合成一行「快审点名的体验原则：<原则名> N 次、…」，按次数从多到少，同一条原则累计 3 次以上的后面注「建议补进出稿规则」；work_item_id 以 test- 开头的是测试，跳过。「本周重点」2～4 条：截止最紧的、建议调整排期的、可以直接出稿的；状态里带 "far" 的远期需求不进本周重点。状态里带 "far" 的需求有的话，「本周变化」最后加一行「远期 N 条：<需求名>（<wake_on 的 M.DD> 重审）、…，开工前自动重审」，期间 PRD 改过的在名字后面注「PRD 有更新」。
   - 已有本周文档时只更新：`lark-cli docs +fetch --as user --doc <url> --detail with-ids` 找到这两个列表的 block id，用 `docs +update --command block_replace` 整体替换；说明条里的「更新于」用 str_replace 改成当前时间。不要 overwrite 整篇，保留别人留的评论。本次没有变化时跳过。
   - 周文档 url 填进第 4 步文件的 links.weekly（所以第 5.5 步第 3 小步也要在第 4 步之前做；本次没有预审任何需求时照常更新）。

## 第 6 步：更新状态
第 4 步文件写入成功后，写回这条需求的 name、prd_url、revision_id、reviewed_at、report、p0、pm_email、prd_type、schedule。第 4 步写入失败的不要更新，下次会重跑。「开工前重审」的，同时删除 far 和 far_prd_changed（下次运行如果它又变成远期，会重新标）。
schedule 给看板标迭代和设计排期用，取本次报告「排期」一节的结论，日期一律 YYYY-MM-DD，算不出的写 null：
`{"iteration": 迭代 D, "dev_start": 开工日 S, "deadlines": [{"cell": "设计深度介入", "label": "P0 清零" | "出稿完成" | "三方过稿" | "设计快速审" | "出稿并过机器检查", "date": ...}, ...], "my": {"start", "end"} | null}`
deadlines 只列本需求实际有页面的格子。my 是 Meegle 里「UI/UX 设计」节点的计划排期：用 mcp__meegle__list_schedule（project_key + work_item_id）取 state_name 为「UI/UX 设计」的节点的 time.start / time.end（只取日期），没有排期就写 null。
写状态文件时：**每次写之前重新读取文件**，只修改本次处理过的条目的字段，其余条目和字段原样保留，然后整份写回。不要用运行开始时读到的旧内容覆盖整个文件。

## 出错处理
Meegle 或飞书读取失败、未登录、工具加载不到时：如果 last_error_date 不是今天，写一个异常文件给机器人：outbox/error-<YYYYMMDDHHmm>.json，字段 {"kind":"error", "title":"PRD 预审运行出错", "detail":"<哪一步失败>：<报错原文，去掉 token>", "work_item_ids":[<受影响的需求编号，没有就空数组>]}（同样先写 .tmp 再改名）。机器人私信设计师并带「重试」按钮。然后把 last_error_date 设为今天。同一天不重复报错。

最后在会话里用一两句话总结本次：处理了几条产品答复、候选几条、预审几条、跳过几条（其中 PRD 小改判为不影响的几条、远期不重审的几条、开工前重审的几条）、生成产品版文档几份、写给机器人的预审结果几份（其中带发给产品问题的几份）、周文档是否新建或更新。