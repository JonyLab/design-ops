# bot · 设计预审机器人（Slack / 飞书）

机器人 Tog（设计助手），本机 launchd 常驻。聊天平台可选 Slack（Socket Mode）或飞书（长连接），都不需要公网地址；下文写「Slack」的地方用飞书时同理，弹框在飞书里是表单卡片。代码结构见文末「适配层」。设计日常只点三次：**开始出稿 → 发给产品 → 快审通过**。

## 消息和按钮（2026-11-17 已实现）

原则：每条消息一个主按钮、最多 3 个，其余进「⋯」。刻意不做：跳过设计确认直接发产品；通知研发；按页面逐个放按钮。

| 消息（发给谁） | 主按钮 | 其他按钮 | ⋯ |
| --- | --- | --- | --- |
| 预审结果（设计，一个需求一条） | **开始出稿** | 发给产品（有 P0 且没发过时）、预审详情（链接） | 重新预审、标记不需要设计、不再提醒、这次不发给产品 |
| 发给产品（产品） | **逐条回复**（提交后变「修改答复」） | 预审详情（文字链接） | — |
| 产品答复了（设计） | **按答复出稿** | 再问一句 | — |
| 出稿任务已排队（设计） | — | 取消（出稿助手领走前） | — |
| 出稿完成（设计，先发 2～4 张截图，附分享页、demo 和画布链接） | **快审通过** | 重出、打开预览（可操作 demo） | 快审通过，直接标记已完成；在 Claude 里调设计；画布改完了，重新导出分享页 |
| 运行异常（设计） | **重试** | — | — |

各按钮做什么：

- **开始出稿**：弹出页面清单。能出的默认勾选（「不介入」页默认不勾，研发可以自己出）；深度介入页另有一组「出 2～3 版对比」，默认勾；被 P0 卡住的列在「暂不能出」里写明等哪条 P0；出稿方式是「待定 / 不出稿」的列在「不在出稿范围」。可写一句给出稿 AI 的补充说明。确认后写出稿任务，台账阶段改「出稿中」。
- **发给产品**：先弹预览，每条问题和选项都能改，清空问题文字就是不问这条；点弹框里的「发给产品」才发出。这是发给产品的唯一入口，定时任务不能绕过。
- **重新预审**：在 state.json 这条需求上写 `force_review: true`（定时任务在跑时先排队，跑完再写），下次定时运行重跑。
- **标记不需要设计**：state.json 写 `no_design: true`（定时任务以后跳过它），台账阶段改「暂停」、下一步写「设计标记：不需要设计」，记进周报。可在 ⋯ 里撤销。
- **不再提醒**：这条需求以后的预审结果不再私信（台账照常更新）。可在 ⋯ 里恢复。
- **按答复出稿**：同一个页面清单，产品答过的 P0 对应的页面自动解锁并默认只勾这些页；答复会带进出稿任务。
- **再问一句**：设计写一个问题（可带选项），点「发给产品」后作为补充问题发给同一个产品，产品仍在表单里答，答复照常落盘、回填。
- **快审通过**：台账阶段改「待过稿」（⋯ 里可直接「已完成」），下一步写「Claude Design 画布」（旧的代码稿写分支名），事件记进 `events.jsonl`，定时任务写周报时列进「本周变化」。
- **重出**：填一句意见，在同一张 Claude Design 画布上按意见重出（出稿助手会按意见改结构，不在原结构上修补）；按答复出稿也接着改这张画布。
- **打开预览**：打开分享平台上的分享页（截图 + 每页设计要点 + 方向对比 + 假设，团队内有链接就能看，重出后同一地址更新），可以直接转给产品、研发；没有分享页时打开 Figma 链接或弹出本机启动命令。⋯ 里「本机打开可交互的稿子」给出本机启动命令和路由。
- **在 Claude 里调设计**（⋯）：打开这份稿子的 Claude Design 画布（设计系统真组件，只有你能看），直接改或留评论让 Claude 改。改完点 ⋯「画布改完了，重新导出分享页」：出稿助手把画布读回来重新截图、打包，分享页和 demo 链接不变。
- **重试**：出稿失败 → 重新排队；发给产品失败 → 重发；队列文件处理失败 → 放回队列；定时任务出错 → 把受影响的需求标记重新预审。

## 和定时任务怎么配合

```
prd-review-shadow（每 30 分钟）──写 outbox/review-*.json──▶ 机器人：预审结果消息
                                └─写 outbox/error-*.json───▶ 机器人：运行异常 [重试]
机器人 ──写 draft-jobs/<id>.json──▶ ai-draft-runner（每 10 分钟，有 ~/Documents 权限）
       ◀─读 draft-results/<id>.json + 截图──┘  网页端在 Claude Design 画布出稿（设计系统），scripts/export-canvas.py 导出、截图，传分享平台
机器人 ──写 replies/*.json、events.jsonl、state.json（force_review / no_design）──▶ prd-review-shadow 回填文档、台账、周报
```

机器人跑在 launchd 里读不了 `~/Documents`，所以不自己起 `claude -p` 出稿，而是交给 Claude 应用的定时任务「AI 出稿助手」（`ai-draft-runner`）。两个任务的提示词备份在 `../scheduled-task/`。

## 文件格式

数据目录 `~/Library/Application Support/prd-review-shadow/`（`~/Documents/prd-review-shadow` 是指向它的符号链接）。字段的权威定义在 `src/types.ts`。

- `outbox/review-<work_item_id>-<时间>.json`：预审结果，`kind: "review"`，含 one_liner、prd_type、title、next_step、schedule、p0[{short, detail}]、pages[{name, system, method, cell, blocked_by, reason}]、counts、links{report_doc, pm_doc, meegle, prd, weekly}、report_path、pm、pm_request（要发给产品的问题，格式同下面的旧请求）或 pm_note。
- `outbox/error-<时间>.json`：`{kind:"error", title, detail, work_item_ids}`。
- `outbox/<id>.json`（旧格式，仍兼容）：单独的发给产品请求 `{id, work_item_id, req_name, pm_name, pm_email, title, doc_url, questions:[{short, question, options?}]}`。
- `draft-jobs/<id>.json` → `running/` → `done/`：出稿任务，pages[{name, method, cell, variants}]、answers、note、feedback、canvas_url（这条需求已有的画布，重出 / 补出接着改）；branch、worktree 只给旧的代码稿用。
- `draft-results/<id>.json` + `draft-results/<id>/*.png`：出稿结果，status ok / error、summary、pages、screenshots、canvas_url、share_url、demo_url、preview；旧的代码稿还有 branch、worktree、commit、checks。
- `replies/`：产品答复；`events.jsonl`：快审通过、不需要设计等周报事件；`bot-state.json`：机器人状态。

## 看板

机器人顺带起一个本机只读网页：<http://localhost:4317>（`src/board.ts`，端口可用 `BOARD_PORT` 改）。按「球在谁手里」分四列：轮到你 / 等产品回复 / AI 出稿中 / 待过稿·已完成，每张卡写等了多久、下一步在 Slack 点哪个按钮、P0 答没答。等产品超过 2 天变黄、4 天变红，顶部写「最该催」的那条。测试数据默认隐藏。每次打开现读 state.json、bot-state.json、replies/，页面每 30 秒自动刷新。

网页上能直接点（和 Slack 按钮走同一套函数，Slack 消息会跟着变）：

| 卡片 | 主按钮 | 其他 / ⋯ |
| --- | --- | --- |
| 预审完 / 产品答复了 | **一键出稿**：按 Slack 弹框的默认勾选（能出的都出，「不介入」页不出，深度介入页出 2～3 版对比，被没答的 P0 卡住的不出；之前出过稿的只出答复解锁的页），弹框里先列出要出哪几页、可写补充说明 | 去 Slack 自己勾选 |
| 机器人上线前预审的（没有页面清单） | **一键出稿** = 重新预审 + 预审结果一到按默认勾选自动出稿（记在 bot-state.json 的 `auto_draft`） | — |
| 等产品回复（旧工作流发的，产品没有答复表单） | **重新发给产品**：从产品版文档（`pm-doc-<id>.xml` 的 P0 表）取问题全文，可改可加选项，确认后机器人私信带「逐条回复」表单 | 催一下 |
| 等产品回复 | **催一下**（等满 2 天变主按钮）：弹出话术可改，确认后机器人私信产品，卡上记「已催 N 次」 | 去 Slack；⋯ 先出不卡的页 |
| 待快审 | **快审通过**；截图点开看大图 | 重出（写一句意见）、打开预览、⋯ 快审通过直接标记已完成 |
| 出稿失败 | **重试** | ⋯ 在 Slack 里看 |
| 轮到你（要勾页面 / 改问题） | **去 Slack 开始出稿 / 按答复出稿 / 发给产品**，直接跳到那条消息 | — |
| 机器人上线前预审的需求 | **重新预审**（Slack 里没有带按钮的消息，重审后机器人会补发） | — |
| 所有进行中的卡 | — | ⋯ 重新预审、标记不需要设计、不再私信提醒；排队中可取消出稿 |
| 页面底部「不需要设计」 | 恢复 | — |
| 轮到你 / 等产品 | — | **往后排**：看板估工作量和排期（`postponePlan`），确认后记 `bot-state.json` 的 `postpones`、state.json 的 `postponed`，台账改暂停、写 events.jsonl；要写 Meegle 的放进 `meegle-ops/<id>.json`，机器人马上起 `claude -p`（规则 `prompts/meegle-writeback.md`）写评论和「UI/UX 设计」排期，结果在 `meegle-ops/results/`，私信结果 |
| 待快审 / 待过稿，稿子没有分享页 | — | **生成分享页**：写一个 `mode: "share"` 的出稿任务（`share_for` 指向原出稿），出稿助手在已有分支上截图、做分享页传分享平台，不改代码；结果回填原出稿的 share_url（bot-state.json 的 `share_jobs`） |
| 轮到你 / 等产品（还没出过稿） | — | ⋯ **关联已有的稿子**：手工让 AI 出的稿，填分支（worktree 路径、分享页可选）。选「出完了」写一份带 `linked` 的结果文件（同 `scripts/link-draft.py`），选「还在出」卡片进「AI 出稿中」，出完点「已出完，待快审」。机器人读不了 ~/Documents，要截图就用 `scripts/link-draft.py` |

**项目**（左侧「规划」）：列出你在 Meegle「Project」上担任角色的项目（如 UI&UX）。每个项目一行：危险 / 关注 / 正常（Meegle 风险 High，或你的需求设计排期晚于还没到的计划上线日 → 危险；Medium、设计排期在上线前 5 天内、或过了上线日还没上线 → 关注）、你的角色、当前节点（节点负责人有你时写「轮到你」并排最前）、上线倒计时、PM、项目下几条需求；看板上属于这个项目的你的需求列在下面。已关闭、已终止的收进底部「已结束」。数据随顶栏「刷新」同步（`prompts/meegle-sync.md` 第 3、4.4、4.5 步）：需求的「关联项目」记在 state.json 的 `meegle_project`，项目概况和你的项目名单记在 bot-state.json 的 `projects`。

只接受 `localhost:4317` 本机页面发来的操作（校验 Host、Origin 和自定义请求头），别的网站借浏览器点不了。「催一下」记录在 bot-state.json 的 `nudges` 里。

## 测试

测试数据的 id 和 work_item_id 都以 `test-` 开头，pm_email 用自己的邮箱，问题就发给自己。测试需求不写 state.json；台账只在文件里带了 `ledger_record_id` 时写（台账里有一行「【测试，可删】出稿链路自测」，`reczz28ab6jmROtU`）。把测试文件先写成 `.tmp` 再改名放进 `outbox/`，30 秒内会收到消息。

## 消息排版（2026-11-26）

「出稿完成」「预审结果」用新零件：顶部一张卡片（标题、副标题、一句结论，链接做成卡片上的按钮），页面清单用表格（一条消息只能一个），质检问题、体验体检、P0 用列表；AI 自评和你不一致时单独一行 ⚠️。底部只留操作按钮。Slack 消息里 card、carousel、table、rich_text 列表能用，alert 不能用（实测）。

## 设计系统待优化（2026-11-26）

`src/ds-backlog.ts`。整条流程见上级 README。设计系统的代码由设计师自己改。

| 在哪 | 主按钮 | 其他 |
| --- | --- | --- |
| Slack：设计系统待优化 · 周 | **过目**：每条可改标题、说明，去掉勾选的以后不再提；确认后进待办池（不建 Meegle 单） | 这周不提 |
| 看板 · 待办池 | **排进下个迭代** | 本迭代、移出（以后不再提） |
| 看板 · 进行中 | **改代码**（缺组件、不合理类另有「出组件方案」）：在 设计系统仓库 开一个 Claude 对话，开场白带好影响评估和做法 | Meegle；没建上的「重试」 |
| 看板 · 进行中（生效后） | **换新组件重出**：对这条出处里还在进行中的需求，按「只换掉手拼部分」的意见重出 | 不换 |

- 排进迭代才建单：Meegle 要求个人需求必填迭代，也没有放待办的迭代，所以待办池只在看板上。建单由 Meegle 回写（`prompts/meegle-writeback.md` 第 3.5 步）做：模板「个人需求」（模板 id 按你的 Meegle 空间填），标题加「【设计系统】」，迭代按看板上选的（本迭代 = 今天之后第一个，下个 = 第二个），P2（3 个以上需求或卡住出稿 P1），需求目标「提升交付效率」，提出方「设计」，描述里列影响评估和出处。先按标题查重，重跑不会建两条。回写白名单为此多了 `search_by_mql`、`create_workitem`。
- 发布才算生效：Meegle 完成后，对比 `ds-sync.json` 里出稿用的设计系统版本时间（出稿助手每小时查一次）；没发新版看板显示「待发布设计系统」并私信一次。发了新版：写一条通用知识进 `agent-knowledge.jsonl`（Tog 照新组件答），列出可回流的需求。
- 验证生效：周整理检查 live_at 之后的新稿子，结果写在清单的 `verified` / `regressed`。
- 待办池健康度：清单和看板显示池子大小和最久等了几周；在池里 8 周没再出现的自动归档。
- 记录在 bot-state.json 的 `ds_backlog`（`batches` 每周清单、`items` 每条问题的状态、出处、影响、回流）。状态随顶栏「刷新」从 Meegle 同步（`ds:<id>` 混在同步清单里，生效两周后不再同步）。

## Tog 代理对话

研发、产品私信 Tog 提问（Slack 也可以从顶栏打开 Tog），`src/agent-chat.ts` 交给设计 agent（`src/design-agent.ts`）作答：

- 先从问题里认需求（编号或需求名）；同一对话接着问沿用上一个需求。
- 提问人：设计师本人、产品（在发过问题的产品名单里），其余按研发算。
- 认不出需求也不回问：按「没指定需求」交给设计 agent，通用问题按设计系统答，它觉得非问不可才问；它反问后，对方的回复和原问题拼起来再答。
- 自己答、先问清楚：直接回。先答后报：回了再私信设计师过目。转给该定的人：告诉提问人已转，私信设计师；转产品、合规、研发也先经设计师。
- 反馈（持续进化的原料）：回答下面有「👍 答对了 / 👎 没答对」，差评可补一句并私信设计师；私信设计师的那条有「答得对 / 判错了」，判错要选应该是哪一档、可写该怎么答；同一对话里接着追问记一笔「追问」。都记在数据目录 `agent-feedback.jsonl`，按问答编号对 `agent-qa.jsonl`。
- 知识库（`src/knowledge.ts`）：私信设计师的那条有「我来答」，设计师写的答案存进数据目录 `agent-knowledge.jsonl`（只适用于这条需求 / 通用），可勾选由 Tog 在原对话里转达；「判错了」里写的「该怎么答」也存进去。设计 agent 答题时材料里带上这条需求的和通用的条目，需求索引里每条附最近 5 条；同类问题照答，和规范冲突以设计师答的为准。
- 回答样式：先在问题下面回一条「正在查…」（Slack 还会显示「正在思考」状态），查完在同一条消息上换成结论和展开；下面一行档位标记（✅ 直接答 / 🟡 设计师会过目 / ❓ 先确认 / ↗ 已转给谁）和依据小标签（📘 设计系统、🧑 设计师答过、📄 需求材料），有设计稿就放「看设计稿」按钮。设计 agent 另给的表格、卡片、步骤、提醒写成文字列表，两个平台显示一样。
- 设计 agent 异步跑，同时最多 2 个；设计系统规范由 `scripts/deploy-bot.sh` 拷到 `~/Library/Application Support/prd-review-bot-ds`，设计系统改了要重新部署。
- Slack：订阅 `message.im`，消息标签不能是只读；想要顶栏入口就打开 Agent experience（见 `slack-manifest.json`）。飞书：订阅「接收消息」事件，见 `docs/feishu-setup.md`。不想开这个功能就不订阅，机器人其余部分照常。

## 运行

Token 存在钥匙串：`prd-review-bot-token`（xoxb-）、`prd-review-app-token`（xapp-）。权限：`chat:write`、`im:write`、`users:read`、`users:read.email`、`files:write`（截图用 files:write 上传），Tog 代理对话另要 `assistant:write`、`im:history`。
常驻：改完代码跑 `bunx tsc --noEmit`，再跑 `../scripts/deploy-bot.sh`，它把 bot 拷到 `~/Library/Application Support/prd-review-bot` 并重载 launchd 服务。
日志：`~/Library/Logs/prd-review-bot.log`。本地调试可直接 `./run.sh`（先 `launchctl unload ~/Library/LaunchAgents/local.design-ops.prd-review-bot.plist`，避免两个进程同时连）。Slack App 配置见 `slack-manifest.json`。

## 适配层

和外部平台打交道的地方都收在几个可替换的模块里，流程代码（`index.ts`、`board.ts`）不直接调任何平台：

| 模块 | 管什么 | 现有实现 | 选哪个 |
| --- | --- | --- | --- |
| `src/chat/` | 发消息、按钮、表单、找人、传截图 | `slack.ts`、`feishu.ts` | `CHAT=slack` / `feishu` |
| `src/ledger.ts` | 台账（每条需求一行的汇总表） | 飞书多维表格（lark-cli）、不写 | `LEDGER=feishu-base` / `none` |
| `src/meegle.ts` + `prompts/meegle-writeback.md` | 往后排时回写需求排期 | Meegle、不回写 | `TRACKER=meegle` / `none` |

消息和表单先描述成和平台无关的结构（`src/chat/model.ts`），`ui.ts` 只产出这种结构，适配器各自画成 Slack Block Kit 或飞书卡片（JSON 2.0）。接新平台的步骤见仓库根目录的 `docs/adapters.md`。
