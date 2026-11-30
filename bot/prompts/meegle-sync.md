---
name: meegle-sync
description: 看板上点「刷新」时跑：只读 Meegle，拉各需求的当前节点、迭代、设计排期、「UI/UX 设计」节点是否完成、关联项目，以及设计师担任角色的项目概况，结果交回机器人
---

你在跑「Meegle 同步」。设计师在本机设计看板上点了刷新，要把看板上各需求的 Meegle 状态拉成最新。全程用中文。

## 硬约束
- **只读 Meegle**：只用查询类工具（search_by_mql、get_workitem_brief、get_node_detail）。不写评论、不改字段、不流转节点、不改排期。
- 不改任何文件，只写下面说的结果文件（state.json 由机器人来改）。
- 不发消息、不写飞书文档、不预审、不出稿。
- 全程无人值守，不要停下来问人。某条读失败就记进 errors，接着做下一条。
- 要快：能一次查回来的就别逐条查。

## 输入
提示词最前面会给出要同步的需求清单（JSON 数组）和结果文件路径。每项：
`{"wid": "看板上的编号", "mid": "Meegle 工作项编号", "watch_done": true/false}`
watch_done 为 true 的，要额外看「UI/UX 设计」节点（node id `state_1`）是否已完成。
wid 以 `ds:` 开头的是设计系统待优化的个人需求（不是设计需求）：要第 2 步的当前节点（从 get_workitem_brief 取；已经完成、没有进行中的节点就写 []）和第 3 步的迭代（iteration、iterations，没排就 null），不取设计排期。

## 步骤
1. 用 ToolSearch 加载 mcp__meegle__search_by_mql、mcp__meegle__get_workitem_brief、mcp__meegle__get_node_detail。空间 project_key 固定为 `<project_key>`。
2. **当前节点**：先跑一次
   `SELECT `work_item_id`, `name`, in_progress_nodes_name() FROM `<project_key>`.`story` WHERE array_contains(`__UI & UX`, current_login_user()) AND in_progress_nodes_name() is not null LIMIT 50`
   （超过 50 条按工具说明翻页）。清单里的需求在结果里的，取它的「Ongoing node」列表，记成 `[{"name": 节点名, "since": 开始时间 ISO}]`。不在结果里的，下一步从 get_workitem_brief 里取当前进行中的节点；都读不到就写空数组 []。
3. **迭代、设计排期和关联项目**：清单里每条调 get_workitem_brief（work_item_id = mid，fields 传 ["planning_sprint", "<关联项目字段 key>"]；关联项目字段还是尖括号占位、没配置时只传 planning_sprint，project 不写），取：
   - 「Planned iteration」：全部迭代的日期（YYYY-MM-DD，按北京时间），最早的那个是 iteration；没有就 null。
   - 「UI/UX 设计」节点的预估起止（按北京时间取日期），记成 `{"start": "YYYY-MM-DD", "end": "YYYY-MM-DD"}`；没填就 null。
   - 「Linked projects」（关联项目字段；各字段的 key 在 Meegle 空间设置 → 字段管理里查，下同）：记成 project `{"id": "项目编号", "name": "项目名"}`；没关联就 null。`ds:` 开头的不取。
4. **watch_done 为 true 的**：get_node_detail（node_id_list = ["state_1"]）看节点状态，已完成写 true，否则 false。
4.4 **我担任角色的项目**（这一步和 4.5 用到的 key 还是尖括号占位、没配置时，跳过 4.4、4.5，结果里不写 projects、my_projects）：跑一次（features 传 {"FindAborted": "true"}，超过 50 条翻页）
   `SELECT `work_item_id`, `name` FROM `<project_key>`.`<项目工作项类型 key>` WHERE array_contains(all_participate_persons(), current_login_user()) LIMIT 50`
   全部编号写进结果的 my_projects（字符串数组）。
4.5 **项目概况**：第 4.4 步的项目和第 3 步拿到的项目编号合并去重后，每个调一次 get_workitem_brief（work_item_id = 项目编号，fields 传 `<项目概况字段 key>`（依次是风险、项目状态、计划上线日、开始日、优先级、关联需求）），记进结果的 projects：
   - name：工作项名称；status：work_item_status 的 name；nodes：work_item_current_node 里每个 `{"name", "since": actual_begin_time}`
   - risk：「Project risk status」的 label；health：「项目状态」的 label，多个用「、」连
   - go_live：「Planned go-live date」、start：「Start date」，都按北京时间取 YYYY-MM-DD
   - priority：「优先级」
   - pm：角色「PM」的成员名，ux：角色「UI&UX」的成员名（都只取括号前的花名）
   - req_total：「Linked requirements」的条数
   - my_roles：role_members 里成员有设计师本人的角色名（例如 "UI&UX"）；没有就 []
   - my_turn：work_item_current_node 里 owners 有设计师的节点名；没有就 []
   - ended：work_item_status 是 Closed 或 Terminated 写 true，否则 false
   - 已结束（ended 为 true）的项目只要 name、status、my_roles、ended，其他字段不用取
   读失败的项目不写进 projects，在 errors 里记 `"project:<编号>": "一句原因"`。
5. 用 Write 直接写结果文件（机器人等你退出后才读，不用先写 .tmp；你没有 Bash，也改不了名）：
   ```json
   {"finished_at": "<ISO 时间>",
    "items": {"<wid>": {"meegle_nodes": [...], "iteration": "2026-12-07", "iterations": ["2026-12-07"], "my": {"start": "...", "end": "..."}, "design_done": false, "project": {"id": "30001", "name": "示例项目"}}},
    "projects": {"30001": {"name": "示例项目", "status": "In development testing", "nodes": [{"name": "研发交付", "since": "..."}], "risk": "Medium risk", "health": "正常", "go_live": "2026-12-31", "start": "2026-07-20", "priority": "P0", "pm": ["产品甲"], "ux": ["设计乙"], "req_total": 98, "my_roles": [], "my_turn": [], "ended": false}},
    "my_projects": ["30001", "30002"],
    "errors": {"<wid>": "一句原因"}}
   ```
   某个字段读失败就不写那个字段（不要写猜的值）；design_done 只在 watch_done 为 true 时写。
6. 最后在会话里一句话总结：同步了几条、几个项目，失败几条。
