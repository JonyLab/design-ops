// 机器人用到的数据结构。文件格式（outbox、draft-jobs、draft-results）以这里为准，bot/README.md 有说明。
import type { Block } from "./chat/model";

export type Question = {
  short: string;
  question: string;
  options?: string[];
  /** 建议答案：预审倾向的结论，出稿会先按它出；到期不回就按它处理 */
  suggest?: string;
};

/** 发给产品的一组问题（预审 P0、或设计追问的补充问题） */
export type Request = {
  id: string;
  work_item_id: string;
  req_name: string;
  pm_name: string;
  pm_email: string;
  title: string;
  doc_url: string;
  questions: Question[];
};

export type Answer = {
  short: string;
  question: string;
  choice?: string;
  note?: string;
  /** 产品勾了「PRD 里已经写了 / 这条不需要定」：这条 P0 是误报 */
  na?: boolean;
  /** 到期没回，按建议答案处理的 */
  by_default?: boolean;
};

export type CorrectionKind = "p0_removed" | "p0_rewritten" | "p0_not_needed" | "page_upgraded" | "no_design" | "missed";
/** 对预审结论的一次纠正（你或产品做的），用来算准确度、每周复盘 */
export type Correction = {
  id: string;
  at: string;
  work_item_id: string;
  req_name: string;
  review_id?: string;
  kind: CorrectionKind;
  /** P0 短标题或页面名 */
  short?: string;
  /** 预审原来的说法 */
  before?: string;
  /** 纠正后的说法、重出意见、产品的补充 */
  after?: string;
  /** new 待复盘；exam 已选进考题；dismissed 看过了，不算预审的错 */
  status: "new" | "exam" | "dismissed";
};
export type DecisionKind = "draft_review" | "page_pick" | "send_pm";
/** 影子决策：agent 的建议 vs 你的实际决定（decisions.ts） */
export type Decision = {
  at: string;
  kind: DecisionKind;
  work_item_id: string;
  req_name: string;
  /** 对应的出稿任务或请求 id */
  ref?: string;
  agent: string;
  human: string;
  agree: boolean;
  /** agent 给的理由 */
  reason?: string;
};
export type MsgRef = { channel: string; ts: string };

export type ReqStatus = "awaiting_designer" | "sent_to_pm" | "declined" | "answered" | "superseded";
export type ReqEntry = {
  /** 用你的 Slack 发的（PM_CHANNEL=slack-as-me）：AI 从私信里读到的产品答复，你核对后才记 */
  as_me_reply?: { replied: boolean; at?: string; answers?: { short: string; answer: string }[]; checked_at: string };
  req: Request;
  status: ReqStatus;
  /** legacy：旧版单独的「待你确认」消息；review：随预审结果消息；followup：设计在答复后追问 */
  origin?: "legacy" | "review" | "followup";
  parent_id?: string;
  designer_msg?: MsgRef;
  pm_msg?: MsgRef;
  answer_msg?: MsgRef;
  pm_user?: string;
  sent_at?: string;
  /** 预审原来提了几条 P0（你在发给产品前删改之前），算 P0 采纳率用 */
  proposed?: number;
  /** 你点了发给产品、排进这位产品的汇总、还没发出的时间 */
  queued_at?: string;
  /** 不回就按建议答案处理的日期（YYYY-MM-DD，北京时间，含当天） */
  due?: string;
  /** 谁提交的答复（Slack 用户 id）；到期按建议处理时为 "default" */
  answered_by?: string;
  answers?: Answer[];
  other?: string;
  answered_at?: string;
};

// ---- 预审结果（定时任务写 outbox/review-<id>.json）----
export type P0 = { short: string; detail: string };
export type Page = {
  name: string;
  /** 所属系统，例如 web-console / APP / 未登记 */
  system?: string;
  /** playground | figma | prototype-kit | 待定 | 不出稿 */
  method: string;
  /** 设计深度介入 | 设计降级处理 | 设计轻介入 | 设计不介入 | 待定 */
  cell: string;
  /** 卡住这一页的 P0 短标题；空表示可以出 */
  blocked_by?: string[];
  /** 卡住或不出稿的原因，一句话 */
  reason?: string;
};
export type Review = {
  kind: "review";
  id: string;
  work_item_id: string;
  req_name: string;
  one_liner: string;
  prd_type: string;
  /** 🔴 / 🟡 / 🟢 */
  light: string;
  title: string;
  next_step: string;
  schedule: string;
  pages_summary?: string;
  note?: string;
  p0: P0[];
  pages: Page[];
  counts?: { p1?: number; p2?: number; pending_dev?: number };
  /** 第一性原理判断：PRD 方案是不是解决问题的最好办法。只给设计师看，不发产品 */
  solution?: { verdict: string; problem: string; why: string; alternative?: string; ask_pm?: string; offload?: string[] } | null;
  links: { report_doc?: string; pm_doc?: string; meegle?: string; prd?: string; weekly?: string };
  report_path: string;
  reviewed_at: string;
  prd_updated?: boolean;
  pm?: { name: string; email: string } | null;
  /** 本次 P0 有变化、需要发给产品时才有；没有时 pm_note 说明原因（例如 P0 和上次相同、产品邮箱未查到） */
  pm_request?: Request | null;
  pm_note?: string;
  /** 只给测试数据用：台账行 id。正式数据从 state.json 里取 */
  ledger_record_id?: string;
};
export type ReviewEntry = {
  review: Review;
  msg?: MsgRef;
  /** 被新版预审取代的旧消息 */
  old_msgs?: MsgRef[];
  pm_req_id?: string;
  muted?: boolean;
  no_design?: boolean;
  drafts?: string[];
  /** 质检没过（已退回重审过一次仍有问题）时的问题清单，消息里会写出来 */
  check_problems?: string[];
};

// ---- 出稿任务（机器人写 draft-jobs/<id>.json，出稿定时任务领取）----
export type DraftPage = { name: string; method: string; cell: string; system?: string; variants: number };
export type DraftJob = {
  id: string;
  work_item_id: string;
  req_name: string;
  review_id: string;
  report_path: string;
  links: Review["links"];
  pages: DraftPage[];
  /** 产品答复过的结论，出稿时按它处理被 P0 卡住的页面 */
  answers?: { short: string; answer: string }[];
  note?: string;
  /** 重出时设计给的一句意见 */
  feedback?: string;
  redo_of?: string;
  /** "share"：稿子已有，只截图、做分享页传分享平台，不改代码；share_for 是要补分享页的那次出稿 */
  mode?: "share";
  share_for?: string;
  /** 网页端页面出到的 Claude Design 画布；重出、按答复补出、更新分享页都接着改这张画布 */
  canvas_url?: string;
  /** 机器质检退回：上一版缺的东西。出稿助手只补齐这些，不改已有设计 */
  qc_fix?: string[];
  /** 设计系统发了新版：只把画布里的设计系统换成这个版本、修好因此坏掉的屏，不改设计 */
  ds_upgrade?: { ds_url: string; ds_title?: string; version: string };
  /** 不发布到 分享平台（说明页和 demo 等设计师确认后再点「重新导出分享页」） */
  no_publish?: boolean;
  branch: string;
  worktree: string;
  created_at: string;
  attempt: number;
};
export type DraftResult = {
  job_id: string;
  /** 手工出的稿子登记进来时才有（scripts/link-draft.py） */
  linked?: { work_item_id: string; req_name: string; report_path?: string; links?: Review["links"] };
  status: "ok" | "error";
  branch?: string;
  worktree?: string;
  commit?: string;
  summary?: string;
  pages?: { name: string; method: string; how?: string; url?: string }[];
  /** 截图绝对路径，放在 draft-results/<job_id>/ 下 */
  screenshots?: string[];
  checks?: { lint?: string; design_gates?: string };
  preview?: { url?: string; steps?: string };
  /** 传到分享平台的分享页（截图 + 说明，团队内可看），重出时更新同一个地址 */
  share_url?: string;
  /** 传到分享平台的可操作 demo（/frame 地址） */
  demo_url?: string;
  /** Claude Design 画布（设计系统），设计自己在里面调 */
  canvas_url?: string;
  error?: string;
  finished_at?: string;
  /** 要设计师动手处理的事（demo 没传上、临时文件没还原等），和设计内容分开写；卡片和私信单独标出 */
  owner_todo?: string[];
  /** 出稿助手的自评：如果它是设计，会点「快审通过」还是「重出」。只用来算一致率，不影响流程 */
  self_review?: { verdict: "approve" | "redo"; reason: string };
  /** 独立顾问按体验原则体检后、出稿助手没改的违反（templates/ux-principles.md） */
  ux_check?: { principle: string; screen?: string; where?: string; issue: string; fix?: string; reason?: string }[];
};
export type DraftStatus = "queued" | "running" | "done" | "failed" | "approved" | "redone" | "cancelled";
export type DraftEntry = {
  job: DraftJob;
  status: DraftStatus;
  status_msg?: MsgRef;
  result?: DraftResult;
  result_msg?: MsgRef;
  /** 快审通过后台账改成的阶段 */
  stage?: string;
  approved_at?: string;
  /** 过稿通过（看板点的，或 Meegle「UI/UX 设计」节点走完自动转的） */
  passed_at?: string;
  passed_by?: "board" | "meegle";
  /** 过稿通过时顺手完成 Meegle 节点：回写任务 id 和结果 */
  pass_op_id?: string;
  /** 「发给产品研发看」：私信了谁 */
  review_shares?: { at: string; to: string[] }[];
  shots_uploaded?: boolean;
  /** 质检问题：退回补出时记的是退回原因；补出后还没过时消息里会写出来 */
  qc_problems?: string[];
};

export type ErrorEntry = { id: string; text: string; retry: string; msg?: MsgRef; done?: boolean };

export type State = {
  requests: Record<string, ReqEntry>;
  reviews?: Record<string, ReviewEntry>;
  drafts?: Record<string, DraftEntry>;
  errors?: Record<string, ErrorEntry>;
  /** 要写进 state.json 的修改，遇到 run.lock 时先排队 */
  pending_patches?: { work_item_id: string; patch: Record<string, unknown>; at: string }[];
  /** 看板上「催一下」的记录，按需求 */
  nudges?: Record<string, { at: string; to: string }[]>;
  /** 看板上对没有页面清单的旧需求点了「一键出稿」：重新预审，结果一到就按默认勾选出稿 */
  auto_draft?: Record<string, { at: string; note?: string }>;
  /** 看板「往后排」：这个迭代排不下，往后推。Meegle 评论和设计排期由「Meegle 回写」定时任务执行 */
  postpones?: Record<string, Postpone>;
  /** 看板「建议排期」填进 Meegle「UI/UX 设计」排期的记录 */
  /** 请假（或公司放假）：排期算工作日时跳过 */
  leaves?: { id: string; start: string; end: string; note?: string; at: string }[];
  /** 转给其他设计师的需求 */
  handoffs?: Record<string, { to_email: string; to_name: string; at: string; op_id?: string; meegle: "queued" | "done" | "failed" | "skip"; meegle_error?: string; slack: "sent" | "failed" | "skip" }>;
  /** 转交过的设计师，看板弹框里当候选 */
  designers?: { email: string; name: string }[];
  /** 下个迭代排期：你点「看过了」的时间和当时这个迭代里有哪些需求（按迭代日期） */
  sched_reviews?: Record<string, { at: string; ids: string[] }>;
  /** 排期提醒已经私信过的原因（按迭代），同样的原因只发一次 */
  review_pings?: Record<string, string>;
  /** manual：你在卡片上手动定的（建议排期把它当固定安排）；meegle：local 表示只记在看板上、没写 Meegle */
  sched_writes?: Record<string, { start: string; end: string; days: number; at: string; op_id?: string; meegle: "queued" | "done" | "failed" | "local"; meegle_error?: string; manual?: boolean }>;
  /** 补分享页的任务：任务 id → 对应的出稿 */
  share_jobs?: Record<string, { draft_id: string; status: "queued" | "running" | "done" | "failed"; created_at: string; error?: string }>;
  /** 预审结果质检没过、已退回重审的需求：下一份结果到了不管过没过都照常私信，然后删掉这条 */
  review_checks?: Record<string, { review_id: string; problems: string[]; at: string }>;
  /** 对预审结论的纠正记录（corrections.ts） */
  corrections?: Correction[];
  /** 等汇总发给你的消息（notify.ts） */
  digest_queue?: DigestItem[];
  /** 等汇总发给产品的请求：产品 Slack id → 请求 id */
  pm_queue?: Record<string, string[]>;
  /** 汇总上次发到哪个时段，例如 "2026-11-20 10:00"，避免重复发 */
  digest_slots?: Record<string, string>;
  decisions?: Decision[];
  /** 设计系统待优化：每周一定时任务整理（outbox/ds_backlog-*.json），你在 Slack 过目后提进 Meegle 个人需求 */
  ds_backlog?: { batches: Record<string, DsBatch>; items: Record<string, DsItem> };
  /** Meegle 项目（需求的「关联项目」），看板顶栏「刷新」时同步；按项目编号，读不到的保留上次的 */
  projects?: { at: string; items: Record<string, ProjectInfo>; /** 你在上面担任角色的项目编号（含已关闭的） */ mine?: string[] };
};

/** Meegle「Project」工作项的概况（只读同步来的） */
export type ProjectInfo = {
  name: string;
  /** 工作项状态，例如 In development testing */
  status?: string;
  /** 进行中的节点 */
  nodes?: { name: string; since?: string }[];
  /** 项目风险状态（Low / Medium / High risk） */
  risk?: string;
  /** 项目状态（正常、延期…） */
  health?: string;
  /** 计划上线日 YYYY-MM-DD（北京时间） */
  go_live?: string;
  start?: string;
  priority?: string;
  pm?: string[];
  ux?: string[];
  /** 项目下关联的需求总数 */
  req_total?: number;
  /** 你在这个项目上担任的角色，例如 ["UI&UX"] */
  my_roles?: string[];
  /** 进行中的节点里负责人有你的 */
  my_turn?: string[];
  /** 已关闭或已终止 */
  ended?: boolean;
};

/** 一条设计系统待优化项（定时任务整理出来的） */
export type DsGap = {
  /** 稳定的英文短名，同一个问题每周都用同一个，用来去重 */
  id: string;
  title: string;
  kind: "缺组件" | "缺写法" | "不一致" | "不合理";
  /** 问题和建议怎么改，两三句 */
  detail: string;
  /** 在哪些需求、哪里出现过 */
  evidence: { source: "canvas" | "ux_check" | "tog" | "audit"; wid?: string; req?: string; text: string }[];
  priority: "P1" | "P2";
  /** 对设计系统本身的影响（定时任务在 设计系统仓库 里查过才写） */
  impact?: DsImpact;
};
export type DsImpact = {
  /** 改哪一层：规范文档 / 组件 / 组件默认值 / 出稿构建（只影响画布） */
  layer: "规范" | "组件" | "默认值" | "出稿构建";
  /** 具体改哪个组件或哪份规范 */
  where: string;
  /** 现有代码里用到的文件数（Grep 得到），不涉及代码写 0 */
  usages: number;
  /** 改了会不会让现有页面的行为或样子变掉 */
  breaking: boolean;
  /** 推荐的最小改法：优先扩展现有组件、改默认值或构建，不新增重叠组件 */
  approach: string;
  /** 会带来的连锁问题：和哪些组件 / 规则重叠、要迁移什么、要谁确认 */
  risk?: string;
};
export type DsBatch = {
  id: string;
  at: string;
  items: DsGap[];
  /** 已经在池里或已提过的条目这周又出现在新需求里：合并出处，已建单的在原单下追加评论 */
  also?: { id: string; evidence: DsGap["evidence"] }[];
  /** 验证生效：发布后的新稿子里不再出现（verified）/ 又出现了（regressed） */
  verified?: string[];
  regressed?: { id: string; evidence: DsGap["evidence"] }[];
  msg?: MsgRef;
  status: "pending" | "sent" | "skipped";
};
export type DsItem = {
  id: string;
  title: string;
  kind: DsGap["kind"];
  detail: string;
  priority: DsGap["priority"];
  impact?: DsImpact;
  /** 累计的出处（回流时据此找受影响的需求） */
  evidence: DsGap["evidence"];
  /** 出现在几个需求里 */
  hits: number;
  batch: string;
  /** 最近一次在新需求里出现的时间（待办池健康度：8 周没再出现就归档） */
  last_seen: string;
  /**
   * backlog 待办池（只在看板，不在 Meegle）/ queued 排进迭代、建单中 / filed 已建单 / failed 没建上 /
   * dropped 你在过目时去掉的（以后不再提）/ archived 在池里 8 周没人动、也没再出现（再出现会回到池里）
   */
  status: "backlog" | "queued" | "filed" | "failed" | "dropped" | "archived";
  /** 排进哪个迭代：current 本迭代 / next 下个迭代 */
  plan?: "current" | "next";
  op_id?: string;
  meegle_id?: string;
  meegle_error?: string;
  at: string;
  filed_at?: string;
  archived_at?: string;
  /** Meegle 上的当前节点（刷新时同步）：Ongoing / Finished */
  meegle_node?: string;
  meegle_node_at?: string;
  /** Meegle 里排到的迭代（发版日 YYYY-MM-DD） */
  iteration?: string | null;
  /** Meegle 上第一次看到它完成的时间 */
  done_at?: string;
  /** 完成后提醒过「发布设计系统新版」：sent 发过提醒 / live 设计系统已经是完成之后发布的版本 */
  done_notice?: "sent" | "live";
  /** 设计系统发布了含这次改动的版本的时间（回流、验证生效从这里起算） */
  live_at?: string;
  /** 回流：受影响、还在进行中的需求 → pending 待处理 / redone 已按新组件重出 / skip 不换 */
  backflow?: Record<string, { name: string; state: "pending" | "redone" | "skip" }>;
  /** 验证生效：verified 发布后的新稿子不再出现 / regressed 又出现了（修了没生效） */
  effect?: "verified" | "regressed";
  effect_note?: string;
};

/** 进汇总的一件事。review / draft_result / answer / error 汇总时按最新状态重画卡片，其余带固定内容 */
export type DigestItem = {
  kind: "review" | "draft_result" | "answer" | "error" | "meegle" | "sched" | "pass" | "legacy" | "pm_default";
  key: string;
  wid?: string;
  /** 汇总消息里的一行 */
  line: string;
  text?: string;
  blocks?: Block[];
  at: string;
};

export type Postpone = {
  at: string;
  /** 原来的迭代、排到的迭代（YYYY-MM-DD） */
  from_iteration?: string;
  to_iteration?: string;
  /** 预估设计排期 */
  start: string;
  end: string;
  days: number;
  reason?: string;
  comment?: string;
  op_id?: string;
  /** Meegle 回写：queued 排队 / done 已写 / failed 失败 / skip 没勾选写 Meegle */
  meegle: "queued" | "done" | "failed" | "skip";
  meegle_error?: string;
};
/** meegle-ops/<id>.json：看板确认后写，「Meegle 回写」定时任务执行 */
export type MeegleOp = {
  id: string;
  work_item_id: string;
  req_name: string;
  comment?: { content: string; mention_email?: string };
  schedule?: { node: string; start: string; end: string; points: number; owner_email: string };
  /** 转给其他设计师：把 role_key 角色从 from 换成 to，节点负责人跟着换 */
  handoff?: { role_key: string; node: string; from_email: string; to_email: string };
  /** 过稿通过：把这个节点点完成（有没填的必填项就不点） */
  finish_node?: { node: string };
  /** 新建一条个人需求（设计系统待优化）；有它时 work_item_id 为空，建好后评论发在新单上 */
  create?: { name: string; description: string; priority: "P1" | "P2"; iteration: "current" | "next" };
  created_at: string;
};
export type MeegleOpResult = { id: string; status: "ok" | "error"; comment?: "ok" | string; schedule?: "ok" | string; handoff?: "ok" | string; finish_node?: "ok" | string; create?: "ok" | string; created_id?: string; error?: string; finished_at?: string };
