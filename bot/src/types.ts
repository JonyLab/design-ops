// 机器人用到的数据结构。文件格式（outbox、draft-jobs、draft-results）以这里为准，bot/README.md 有说明。

export type Question = { short: string; question: string; options?: string[] };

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

export type Answer = { short: string; question: string; choice?: string; note?: string };
export type MsgRef = { channel: string; ts: string };

export type ReqStatus = "awaiting_designer" | "sent_to_pm" | "declined" | "answered" | "superseded";
export type ReqEntry = {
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
  /** 传到分享平台的分享页（截图 + 说明，公司内可看），重出时更新同一个地址 */
  share_url?: string;
  /** 传到分享平台的可操作 demo（/frame 地址） */
  demo_url?: string;
  /** Claude Design 画布（设计系统），设计自己在里面调 */
  canvas_url?: string;
  error?: string;
  finished_at?: string;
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
  shots_uploaded?: boolean;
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
  /** 补分享页的任务：任务 id → 对应的出稿 */
  share_jobs?: Record<string, { draft_id: string; status: "queued" | "running" | "done" | "failed"; created_at: string; error?: string }>;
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
  created_at: string;
};
export type MeegleOpResult = { id: string; status: "ok" | "error"; comment?: "ok" | string; schedule?: "ok" | string; error?: string; finished_at?: string };
