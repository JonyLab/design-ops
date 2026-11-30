---
name: ai-draft-runner
description: 工作日每 10 分钟领一个「设计助手」机器人排的出稿任务：网页端页面在 Claude Design 里用 设计系统 出可交互的稿，导出截图、传 分享平台；APP 页出到 Figma；结果交回机器人
---

你在跑「AI 出稿助手」。设计师在「设计助手」机器人（Slack 或飞书）里点了「开始出稿 / 按答复出稿 / 重出 / 重试」，机器人把出稿任务写成文件，你负责领取并出稿，结果写回文件，机器人会把截图私信给设计师。全程用中文。

## 硬约束
- **全程无人值守，不要停下来问人、不要等确认。** 某个操作被拒绝或做不了，就换一种办法；实在做不了，把原因写进结果文件的 error（或 summary 里注明），照常收尾。
- 不发任何消息：不用 Slack / 飞书的消息工具、不调聊天平台的接口、不用 webhook。结果只写进 draft-results/，由机器人发。
- **不改任何代码仓库**：~/Projects/design-system 只读（读规范、读设计系统登记表），不建 worktree、不切分支、不提交。（只补分享页且任务没有 canvas_url 的旧稿子例外，见下文。）
- 不改 Meegle、飞书文档和台账（台账由机器人改）。
- 对外只做两件事，都是本任务明确要求的：
  1. 在 Claude Design 里建 / 改本需求的画布（Artifact 工具，默认只有设计师能看），**不要去改画布的分享设置**；
  2. 把分享页和可操作 demo 传到分享平台，访问级别只用 tenant_internal（团队内有链接可看），不用 public。

## 文件
数据目录：~/Library/Application Support/prd-review-shadow/（~/Documents/prd-review-shadow 是指向它的符号链接）
- `draft-jobs/<id>.json`：待领取的任务。`draft-jobs/running/`：正在出的。`draft-jobs/done/`：出完的。
- `draft-results/<id>.json`：结果；截图、导出包放 `draft-results/<id>/`。
- `draft-jobs/runner.lock`：防止两次运行同时出稿。

任务字段：id、work_item_id、req_name、report_path（完整预审报告）、links（report_doc 预审详情、pm_doc 产品版、prd、meegle）、pages[{name, method, cell, system, variants}]（variants=3 表示出 2～3 版不同结构对比）、answers[{short, answer}]（产品对 P0 的答复，按它出被 P0 卡住的页面）、note（设计师的补充说明）、feedback（重出时设计师的一句意见）、redo_of（重出时原任务 id）、**canvas_url（这条需求已有的 Claude Design 画布，有就接着改它，不要新建）**、mode / share_for（只补分享页）、attempt。branch、worktree 是旧字段，网页端出稿不用。

## 设计系统新版本检查（没有出稿任务时做；Artifact 工具不可用就跳过）
设计师维护的设计系统发新版后，画布里存的还是旧副本，要换成新版。这一步只负责发现新版、通知机器人排任务，不改画布、不发布任何东西。
1. 要盯的设计系统：团队的设计系统 `<你的设计系统 Artifact 链接>`（和第 2 步出稿用的是同一个）。
2. **每小时最多查一次**：先看第 3 条的 ds-sync.json，这条的 checked_at 在 60 分钟以内就跳过整段，直接结束。否则 Artifact `list`（`url` = 它，`scope: "files"`），结果头部写着当前版本（`version 1795…-xxxx`）。
3. 读数据目录的 `ds-sync.json`（`{"<地址>": {"version", "checked_at"}}`）。没有这个文件或没有这条：只把当前版本记进去（当作起点），不排任务。版本和记录一样：只更新 checked_at（每次查完都要更新，下一小时才会再查）。
4. 版本变了：在数据目录的 `outbox/` 写 `ds_update-<YYYYMMDDHHmm>.json`（先写 .tmp 再改名）：`{"kind": "ds_update", "ds_url": "<地址>", "ds_title": "设计系统", "version": "<新版本>"}`，再把新版本和 checked_at 记进 ds-sync.json。机器人会给还在进行中的稿子各排一个「换设计系统」任务。

## 第 0 步：领任务
1. runner.lock 存在且修改时间在 120 分钟以内：上一次定时运行还在出，直接结束（机器人起的出稿不用这个锁）。否则写入 runner.lock（内容为当前时间），本次结束时（包括出错）删除它。
2. 先看 draft-jobs/running/ 里有没有修改时间超过 120 分钟的任务（上次运行中断留下的）：有就把它移回 draft-jobs/ 重新排队。
3. 列出 draft-jobs/ 下的 *.json（不含子目录、不含 .tmp），没有就做下面的「设计系统新版本检查」，做完删锁结束。
4. 按 created_at 从早到晚，跳过和 running/ 里某个任务同一个 work_item_id 的（同一需求共用一张画布，不能同时改），取第一个 `mv` 到 draft-jobs/running/（机器人看到它在 running 里就会显示「AI 正在出稿」）。mv 失败说明刚被机器人起的出稿领走了，换下一个。**一次只领一个、出完再领下一个**：这个任务走完第 1～5 步、移到 done/ 之后，回到本节第 3 条重新列队列（期间可能有新排上的），还有就接着领、接着出，直到队列空了再收尾，不要只出一个就结束（设计师 2026-11-26 要求：前面排着小任务时，后面的不该干等下一轮）。每领一个新任务时把 runner.lock 的内容和修改时间刷新成当前时间，免得出得久被下一轮当成中断。某个任务出错照常写 error 结果、移到 done/，不影响接着领下一个。

## 进度（看板上显示）
设计师在看板「AI 出稿中」卡片上看进度。每到下面的节点，覆盖写一次 `draft-results/<id>/progress.json`（先写 `.tmp` 再改名）：`{"step": <1～5>, "text": "<一句话：正在做什么，例如「画布出稿：方向 A 第 2/3 屏」>", "canvas_url": "<画布地址，建好后就带上>", "at": "<ISO 时间>"}`。
- step 1 读需求；2 画布出稿（建好画布、拿到地址后**马上**写一次，之后每发完一屏更新 text）；3 导出截图；4 上传分享页和 demo；5 写结果。
- 只补分享页的任务从 3 开始写。写不了不影响出稿，跳过即可。

## 第 1 步：读输入
- 读 report_path 的完整报告：需求速览、结论、P0/P1、页面分流表（每页的出稿说明、覆盖度、依据）、研发待定。
- 从 ~/Projects/design-system（只读）读 `CLAUDE.md`、`docs/design-collab-workflow.md` 第 2 节（出稿说明 6 项、各格子怎么出稿、出稿规则）和 `.claude/skills/prd-review/references/systems.md`（系统登记表），了解页面属于哪个系统、该长什么样。
- 有 answers：被 P0 卡住的页面按答复的结论出，在说明里写清依据。有 note、feedback：优先满足。feedback 是对上一版的意见，重出时**按意见改结构，不要在原结构上修修补补**。
- **有 qc_fix（机器质检退回）**：上一版缺东西，qc_fix 列的就是缺什么（例如少出了哪几页、截图文件找不到、分享页或 demo 打不开）。这次**只补齐这些，不改已有页面的设计**：接着 canvas_url 那张画布，补出缺的页；截图、分享页、demo 按第 3、4 步重新导出、重新传（slug 不变）。feedback 在这种任务里是更早一次的意见，已经满足过，不要再按它改结构。交结果前逐条对照 qc_fix 自查。
- 报告的默认假设（P1、研发待定）照报告里给的建议出，在说明里列出来。
- **问题与方案**：报告里有「## 问题与方案」一节时先读它。动手前先想清楚这条需求要解决的真问题，每屏都围着它设计：主操作、默认值、信息层级都服务于「问题解决后什么样」。
  - 结论是「可以更好」或「方向存疑」：主流程（最重的那个深度介入页，没有就是第一个要出的页）**多出一行替代方向**，行标题写「替代方向：<一句话说和 PRD 哪里不同>」，按报告里的替代解法出 2～3 屏关键状态，旁边便签写：它解决的是什么问题、比 PRD 方案省了什么、依赖哪个业务前提要产品确认。PRD 原方案照常出，行标题写「按 PRD」。variants=3 时替代方向算其中一个，不额外加行。
  - 结论是「最优」或没有这一节：照常出，不加替代方向。
  - 有 answers 且产品答复已经否掉了替代方案依赖的前提：不出替代方向，在便签里写一句原因。
  - feedback、qc_fix 任务：沿用上一版已有的方向行，不新增替代方向（除非 feedback 明确要）。
  - 结果 summary 里写一句：出了哪个替代方向、为什么；没出就不写。
- **体验原则**：读 ~/Projects/design-ops/templates/ux-principles.md，按「出稿时怎么做」一列出稿，和设计系统规则同等重要。报告「问题与方案」里有「留给用户的复杂」表的，按「系统可以怎么做」直接出进稿子（例如字段预填、自动带出、给批量），依赖的前提写进便签请产品确认；产品答复否掉的除外。

## 第 2 步：出稿（只出 pages 里列的页面）

### 网页端页面（method 是 playground、prototype-kit，或别的后台 / 网页页面）→ Claude Design
**画布**
- 任务有 canvas_url：就在这张画布上改（按答复补出就加新屏，重出就按意见改结构），不要新建。先 `read` 它的 `project/canvas.json`，按 Design 类型的「Revising」规则改。
- 没有 canvas_url：用 Artifact 工具新建一张 Design 画布：`type_url` = `<Claude Design 里 Design 类型的 type_url>`，`title` = 「【AI 出稿】<需求名>」，`auto_open` 不传（无人值守，不要弹出页面）。按返回的类型说明（Design 的 SKILL）出稿；本文和它冲突时以本文为准。
- 工作目录用 `~/Library/Application Support/prd-review-shadow/draft-results/<id>/canvas-src/`（`root` 指向它，文件放在 `project/` 下），不要用 /tmp。
- 画布的网址写进结果的 canvas_url。

**设计系统：一律用团队的设计系统**（设计师指定，不用别的、不用默认的、不自己配色）
- 地址：`<你的设计系统 Artifact 链接>`。组件全局名和安装文件夹以系统自己的说明为准：先读系统的 `project/design-system.json`（或 README）里写的 namespace，装到画布的 `project/ds/<namespace>/`（Design 类型规定文件夹按 namespace 起名），组件全局名是 `window.<全局名>`。**下文统一用 `DS` 代指这个全局名、`ds/ds/` 代指这个文件夹，写的时候换成系统实际的名字**。按 Design 类型说明的「Install」和 `artifact-type/reference/design-system-components.md` 装：用 `files` 的 `{artifact, path}` 由服务器把系统 README 里列的样式、字体、组件包（bundle.css、bundle.js）、`tokens.json` 拷到这个文件夹下同样的相对位置，`designSystems` 里加一条记录。画布已经装过（重出、补出）就不用重装；旧画布记录的是旧版系统时沿用旧系统，不要换装。
- 动手前先读系统的 `project/README.md`，用到哪个组件就先读它的组件说明（一次并行读完）；整页先读外框组件（例如 AppShell）。
- 整页用系统的外框组件包起来（`locale="zh-CN"`），页面内容放进内容卡片；面包屑和操作按钮在卡内首行。组件全部用真组件：`<x-import component-from-global-scope="DS.Button" ...>`，图标用 `DS.Icons.<Lucide 名>`，外层包 `DS.UiConfigProvider locale="zh-CN"`（系统默认英文时，我们出中文稿）。颜色只用系统的语义类和变量（`var(--background)`、`var(--foreground-muted)`、`var(--border-subtle)`、`var(--primary)` 等），不写 hex、不用原色色阶；品牌色只给主按钮、选中态、焦点、链接；二级导航、分页、Tab 的选中保持中性；一个区域只一个主按钮，放操作组最右；链接用 `TextLink`；单号、账号这类字母数字混排的串用等宽字体，金额、日期、数量不用。
- 每屏的 `<head>` 在 `support.js` 那行后面依次引用系统的样式、字体和组件包（`ds/ds/` 下）。
- **画布里挂组件的坑**：画布会给每个 `<x-import>` 外面包一层看不见的 `<div style="display:contents">`。组件靠「直接子元素」排版的，用 `<x-import>` 一层层嵌就会散架，看起来像没用组件：比如提示条里的图标掉到单独一行、不变色；键值列表的标签列对不齐、值被逐字折行。所以这类组件**整块在 `renderVals()` 里用 `h()`（`React.createElement`）拼好，再用一个 `{{…}}` 放进页面**，和面包屑、页头按钮的做法一样：
  - 提示条（Alert，连同图标、标题、说明）；
  - 键值列表（DescriptionList 一类，连同分组、行和值部件）；
  - 组件说明里写着「直接作为子元素」「放在第一个子元素」或用子件对齐网格的，同样处理。拿不准就用 `h()` 拼。
  按钮里的图标、表格行列这类不靠直接子元素的，照常用 `<x-import>`。
- **设计系统有的就用，不许手拼**（出过事：指标卡手拼成按钮、业务列表用了静态表格）：动手前对照系统的组件清单，页面上每一块先找对应组件，对得上就必须用它，不许用 div、button 加样式拼一个长得像的。常见对应（按你的系统改名字）：
  - 能点、点了切视图或筛选的一排统计 → 带切换的指标卡组件；只展示、不能点的统计 → 普通卡片（指标名 + 数值）。
  - 业务列表页、要翻页 / 排序 / 勾选 / 加载 / 空态的表 → 数据表格组件（DataGrid 一类，下面接分页）；静态表格只给详情页、弹窗里几行写死的小表。数据表格在画布里的写法：在 `renderVals()` 里建表，表和列定义缓存在 `this` 上（不能每次新建），把表格状态接到 `this.state`。
  - 筛选 → 筛选标签 + 弹出层；空态 → Empty；状态 → Badge；加载 → Skeleton。
  确实没有对应组件时才自己拼，并在便签里记一笔「缺口：<缺什么>」（设计系统待优化周整理会收走）。
- **防止换行乱掉**：单号、账号、金额、日期、时间都不许折行（`whitespace-nowrap`）；弹窗、抽屉、侧栏卡片这类窄区域里的键值用一列，标签写短；三列只给内容区宽度够的详情页用。
- **参照样板**：设计师用同一套系统做过的一张画布 `<参照样板画布链接>`。开始前 `read` 它的 `project/canvas.json`、`project/Main.dc.html`、`project/Panel.dc.html`，照它的组织方式出：共用的界面做成一个组件屏（如 Panel，用 `mode` 属性切状态），各状态屏用 `<dc-import name="Panel" mode="...">` 引用；画布上按行排，每行一个 `title1` 标题；待确认、假设写成便签。只读，不要改它。

**怎么出**
- 页面像上线后的样子：真实的后台框架（页头、筛选、表格 / 卡片、侧栏、底部操作区），示例数据像真的（中文姓名、账号、金额、时间），不写 lorem ipsum。
- **要可交互**：每屏 `"is_interactive": true`、`"expand": "fill"`、宽 1440 高 900（长页面按实际高度）。按钮能点：切页签、勾选、展开、弹窗打开 / 关闭、提交后出提示，用 `state` / `setState` 做；跨屏跳转用 `<a href="Other.dc.html">`。不真提交。
- 关键状态各出一屏（有数据 / 空 / 加载中 / 校验错误 / 危险操作确认），按报告的出稿说明挑，一般 4～8 屏。
- **评审辅助信息不进页面正文**（设计师明确要求）：改动说明、出稿假设、待确认、草稿备注一律写成画布上的便签（notes，放在对应行右边），页面内容区只放真实的产品界面。
- variants=3 的深度介入页：出 2～3 版**结构不同**的方向（不是换颜色），每个方向一行，行标题写「方向 A：<一句话取舍>」。
- 页面原型、集合楼层图、表单宿主、主操作按报告的出稿说明来；新模式在便签里标出来。缺组件时用现成组件组合顶上，在便签里记一笔「缺口」。
- 按 Design 说明「写一个文件、发一个」的节奏发；不用为了检查去回读画布，第 3 步的导出会把画布读回来。

### APP 页面（method 是 figma）→ Figma
先用 Skill 工具加载 figma:figma-use 和 figma:figma-generate-design。组件库 fileKey `<你的 Figma 组件库 fileKey>`，用库里的组件和变量。新建一个文件「【AI 出稿】<需求名>」（先加载 figma:figma-create-new-file），每页一个 frame。截图用 Figma 的截图工具保存到 `draft-results/<id>/`。Figma 工具不可用时这一页记为失败，写明原因，其他页照常出。

## 第 3 步：导出画布、截图（有 Claude Design 页才做）
1. 用 Artifact `list`（`url` = 画布，`scope: "files"`）看画布有哪些文件，再用 `read`（`url` = 画布，`paths`）一次读下：`project/canvas.json`、所有 `project/*.dc.html`（含子目录）、`project/ds/` 下全部文件、`artifact-type/dc-runtime.js`。结果会说文件存在哪个目录（`…/artifact-files/<编号>/`）。
2. 导出、截图、两页上传都由第 4 步的 publish-draft.py 一次做完，这一步只做排版自查。
3. **排版自查（必做）**：另跑一次同样的命令，`--shots` 指到 `draft-results/<id>/check/`，`--shot` 列出**全部**状态屏（不含被引用的组件屏），用 Read 逐张看。下面任何一条成立就回画布改对应的屏，改完重跑导出，最多两轮：
   - 中文、单号、金额被逐字或拆开折行，文字被截掉、溢出容器；
   - 组件散架：提示条的图标单独一行，键值对不齐、挤成多栏，按钮或标签像没有样式；
   - 弹窗、抽屉里内容挤在一起，或页面正文里出现评审辅助文字。
   两轮后还有问题，在 summary 写清楚是哪屏什么问题，self_review 写 redo。检查用的截图不放进分享页。
3.5 **体验体检（必做，换设计系统和只补分享页的任务不做）**：排版自查通过后，用 Agent 工具开一个独立顾问子任务（model 用 opus）。**只给它**：第 3 条的全部状态屏截图路径、ux-principles.md 的路径、需求的「一句话」和报告「问题与方案」里的真问题；**不给**你的出稿思路、便签、方向取舍，免得它替稿子找理由。说明原样写给它：「你是体验顾问，原则是复杂留给系统、不留给用户。用 Read 逐张看截图，对照 ux-principles.md 的『体检时算违反』一列，找出这份稿子最影响用户的违反，最多 5 条，按影响从大到小。每条只回 {principle: 原则编号和名字, screen: 截图文件名, where: 屏上哪个位置, issue: 一句话说用户会遇到什么麻烦, fix: 一句话说怎么改}。没把握的不报，不报设计系统配色和排版问题。只回 JSON 数组，没有就回 []。」
   - **默认全部改掉**（设计师 2026-11-26：查出问题就要修，不要留给人）。回画布改，重跑导出，只改一轮。改的范围不受这次意见限制：体检指出的屏不在这次意见里也要改，只改指出的那一处，不动别的设计。
   - **只有这三种情况可以不改**，reason 必须写成其中一种：
     1. 「和 PRD 或产品答复冲突：<原文一句>」——改了就违背产品已经定的事；
     2. 「这是方向 X 的取舍，方向 Y 已经给了另一种解法」——几个方向并排对比时，问题正是这个方向的代价，改了方向就没区别了；
     3. 「设计系统不支持：<缺什么>」。
     「这次意见范围外」「等方向定了再统一改」「要研发确认」都**不算**理由：要研发或产品确认的，照更好的方案出，把依赖的前提写进便签请对方确认（复杂留给系统，不能因为要确认就先出差的那版）。
   - 没改的条目写进结果的 ux_check（格式同上，另加 reason）；改掉的不写，在 summary 里用一句话带过「体检改了 N 处」。子任务失败就省略 ux_check，summary 注明「体验体检没跑成」。
4. 失败（缺文件、截不到图）：按报错补读文件再跑一次；仍不行在 summary 里写一句，照常往下走（画布本身能看就算出稿成功）。
5. **Artifact 工具找不到**（工具列表和 ToolSearch 搜 "Artifact" 都没有）：不要拿本机留下的旧画布文件导出（设计师可能在画布里改过，导出来是旧版）。直接写 status error，error 写「这次运行没有 Claude Design 工具，读不到画布；在 Claude 应用侧边栏『已计划』里对 AI 出稿助手点『立即运行』重试」。新出稿同理，建不了画布就报这个错。

## 换设计系统（任务带 "ds_upgrade"）
设计系统发了新版，这次**只把画布里的设计系统换成新版，修好因此坏掉的屏，不改设计**（布局、文案、方向、交互都不动）。任务带 no_publish：**不做第 4 步，不传 分享平台**，说明页和 demo 等设计师看过再点「重新导出分享页」。
1. 读画布的 `project/canvas.json`，看 `designSystems` 里这个设计系统的记录：version 已经等于任务里的 ds_upgrade.version，说明已经是新版，跳到第 4 条直接写结果（summary 写「已经是新版，没改动」）。
2. 重新安装：读设计系统的 `project/README.md` 和画布的 `artifact-type/reference/design-system-components.md`「Installing」一节，按它把 `project/ds/<原来的文件夹>/` 下的文件（组件包、样式、tokens、字体，README 里点名的那些）从设计系统**原样复制**成新版（用 publish 的 `files` 里 `{"artifact": <设计系统地址>, "path": <它的路径>}` 让服务端复制，不要自己改写内容），文件夹名不变；最后读一次最新的 canvas.json，只把这条记录的 version 改成新版本、copiedAt 改成现在，其他键原样保留，和文件一起发。
3. 按第 3 步读下画布全部文件，做第 3 步的排版自查（全部状态屏）。新版改了组件用法导致哪屏报错、空白、组件散架、样式变了的，按设计系统新 README 的写法改那屏的代码，让它回到原来的样子；最多两轮。
4. 写结果（第 5 步格式）：status ok；canvas_url；screenshots 挑 2～4 张自查截图（受影响最大的屏优先）；pages 照任务的 pages 列，how 写「换新版设计系统」或「换新版并修复：<修了什么>」；summary 两三句：设计系统换到哪个版本、新版有什么变化影响到稿子、修了哪几屏（没有受影响就说没有），末尾写「说明页和 demo 还是旧版，确认后点『重新导出分享页』」；不填 share_url、demo_url。self_review 只看「换完是否和原来一样、有没有坏屏」。改不好的屏在 summary 写清楚，self_review 写 redo。

## 只补分享页（任务带 "mode": "share"）
稿子已经出好，这次只（重新）导出分享页和 demo。**不改稿子。**
- 任务有 canvas_url（设计师在画布里改过，要更新链接）：跳过第 1、2 步，直接第 3 步读画布、第 4 步用 publish-draft.py 发布（地址不变，原地出新版本）。结果 status ok，带 share_url、demo_url、screenshots、canvas_url、summary（一句话说这次更新了什么），不填 branch。
- 没有 canvas_url（以前在 设计系统仓库 playground 出的旧稿子）：分支必须已存在，不存在就写 error「分支 <branch> 不存在」。`git -C ~/Projects/design-system worktree list` 找到检出它的 worktree（没有才在任务的 worktree 路径 `worktree add`，不加 -b），`bun install`，在 apps/playground 下后台起 `vp dev --port <空闲端口>`，用 chrome-devtools MCP 按 1440×900 截图（整页最多 10 张），截完立刻按端口关掉 dev server。可操作 demo 用 `zsh ~/Projects/design-ops/scripts/build-share-demo.sh <worktree> <原型路由> <draft-results/<id>/demo>` 打包。不改代码、不提交、不 stash。然后照常第 4 步。
- 上传失败写 status error，error 写原因（机器人会告诉设计师）。

## 第 4 步：发布可操作 demo 和说明页（传到 分享平台）
**两页一起发，用一条命令，不要自己写说明页 HTML、不要自己拼 curl。** 说明页由脚本直接从画布生成：分区取画布的大标题，每区放该区每一屏的截图和该区的批注（蓝色=方向取舍，橙色=说明与假设；灰色设计系统批注不放），所以**出稿时要把方向取舍、出稿假设、待确认问题写进画布对应分区的蓝 / 橙色批注**，说明页才完整。
1. 用 ToolSearch 加载 分享平台 工具，`request_upload_token` 申请两个凭证（都是 access_level=tenant_internal）：demo 用 kind=bundle、slug=`ai-draft-<work_item_id>-demo`；说明页用 kind=single、slug=`ai-draft-<work_item_id>`。凭证 5 分钟过期，拿到马上用。
2. 跑：
   ```
   python3 ~/Projects/design-ops/scripts/publish-draft.py --wid <work_item_id> --canvas-dir <第 3 步读画布的目录> \
     --canvas-url <画布地址> --canvas-version <Artifact list 结果头部的版本> \
     --demo-token <demo 凭证> --page-token <说明页凭证> --summary "<一句话：这版改了什么>"
   ```
   它会导出 demo、给每一屏截图、生成说明页、两页上传（地址不变，原地出新版本），并在 canvas-sync.json 记下发布的画布版本和第几版。最后一行 JSON 有 demo_url、share_url、screenshots（全部屏）。结果文件的 screenshots 从里面挑最能说明设计的 2～4 张。
3. 失败（凭证过期就重新申请一次再跑）：仍不行不影响出稿结果，写进结果的 owner_todo：「分享页 / demo 没传上去：<原因>」。

## 第 5 步：写结果
写 `draft-results/<id>.json`（先写 `<id>.json.tmp` 再改名）：
```json
{"job_id":"<id>","status":"ok",
 "canvas_url":"<Claude Design 画布地址>",
 "summary":"两三句：出了什么、按什么假设出、需要设计师重点看哪里（只写设计，不写下面 owner_todo 的事）",
 "owner_todo":["要设计师动手的事，一件一句：demo / 分享页没传上、临时改的文件没还原（写清在哪、怎么还原）、读不了某个文件夹……没有就省略这个字段"],
 "pages":[{"name":"<页面>","method":"Claude Design","how":"一句话：这页怎么出的，有几屏、几个方向各是什么"}],
 "screenshots":["<截图绝对路径>", "..."],
 "share_url":"<分享平台分享页地址>",
 "demo_url":"<可操作 demo 地址，以 /frame 结尾>",
 "preview":{"url":"<demo_url>"},
 "self_review":{"verdict":"approve 或 redo","reason":"一两句理由"},
 "ux_check":[{"principle":"1 系统能判断的，不留给用户","screen":"<截图文件名>","where":"<位置>","issue":"<用户会遇到的麻烦>","fix":"<怎么改>","reason":"<为什么这次没改>"}],
 "finished_at":"<ISO 时间>"}
```
**self_review（自评）**：写结果前，假设你是设计师在快审，看自己的截图回答「这一版我会点快审通过还是重出」。这只用来和设计师的实际选择对比、算一致率，不影响流程，所以**照实判断，别给自己放水**。下面任何一条成立就写 redo，reason 写最主要的那条：
- 任务有 feedback（重出意见），而这一版没有按意见改出看得见的变化（例如意见点名的组件、页面没换）；
- 任务 pages 里有页面没出，或某屏截不到、看不清；
- 有产品答复（answers）的地方没按答复出，或被 P0 卡住的结构还是按猜的出；
- 这是重出（有 feedback）而意见没有全部落实；
- 关键状态缺了（空、加载、校验错误、危险操作确认里该有的没有）；
- 页面正文里出现了说明、假设、待确认这类评审辅助文字，或用了设计系统以外的配色、组件；
- 设计系统有对应组件的地方手拼了（统计栏没用 MetricTabs / Card，业务列表没用 DataGrid 等），且便签里没记「缺口」；
- 排版自查还有没改掉的折行、截字、组件散架；
- 深度介入页的几个方向其实只是换了颜色或位置，结构没有不同。
都不成立写 approve，reason 写这版最可能被挑的一点。拿不准就写 redo。
Figma 页的 pages[].method 写 "figma"，pages[].url 填 Figma 链接。没有 Claude Design 页时不填 canvas_url。不填 branch、worktree、commit、checks。然后把 running/<id>.json 移到 done/。
任何一步失败导致没有可看的稿子：写 `{"job_id","status":"error","error":"<哪一步、什么原因、设计师要做什么>","canvas_url"（已经建了画布就带上）,"finished_at"}`，同样把任务移到 done/。机器人会私信设计师并带「重试」按钮。

队列空了才收尾：删除 runner.lock，在会话里每个任务用一两句话总结：出了哪个任务、几屏、画布地址、截图几张、分享页和 demo 传没传上。
