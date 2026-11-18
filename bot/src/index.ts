// 设计预审 Slack 机器人（Socket Mode，不需要公网地址）。
// 预审结果 → 私信设计（开始出稿 / 发给产品 / 预审详情 / ⋯）→ 产品逐条答复 → 按答复出稿 / 再问一句
// 出稿任务写进 draft-jobs/，由 Claude 应用的定时任务 ai-draft-runner 领取执行，结果写回 draft-results/。
import { App, type BlockAction, type ButtonAction, type OverflowAction, type ViewSubmitAction } from "@slack/bolt";
import type { KnownBlock } from "@slack/types";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  BASE, DESIGN_REPO, DRAFT_ROOT, JOBS, JOBS_DONE, JOBS_RUNNING, OUTBOX, OUTBOX_DONE, REPLIES, RESULTS, RESULTS_DONE,
  flushPatches, isTest, ledgerUpdate, meegleUrl, loadState, logEvent, now, patchShadow, readShadow, saveState, stamp, trunc, writeJsonAtomic,
} from "./store";
import { startBoard } from "./board";
import { MEEGLE_OPS, MEEGLE_RESULTS, MEEGLE_RESULTS_DONE, kickMeegle } from "./meegle";
import { kickReview, kickRunner, watchJobs } from "./runner";
import type { Answer, DraftEntry, MeegleOp, MeegleOpResult, Question, DraftJob, DraftResult, MsgRef, ReqEntry, Request, Review, ReviewEntry, State } from "./types";
import {
  answerBlocks, draftModal, draftResultBlocks, draftStatusBlocks, errorBlocks, followupModal, isDeep, legacyDesignerBlocks,
  normMethod, pageState, pmBlocks, previewModal, redoModal, replyModal, reviewBlocks, sendPmModal, tweakModal,
} from "./ui";

const DESIGNER_EMAIL = process.env.DESIGNER_EMAIL ?? "";
if (!DESIGNER_EMAIL) throw new Error("缺少 DESIGNER_EMAIL：设计师的 Slack 邮箱，见 config.example.env");
const POLL_MS = 30_000;

const app = new App({ token: process.env.SLACK_BOT_TOKEN, appToken: process.env.SLACK_APP_TOKEN, socketMode: true });
const client = app.client;

// 所有改状态的操作串行执行，避免轮询和点击同时写 bot-state.json 互相覆盖
let chain: Promise<unknown> = Promise.resolve();
function withState<T>(fn: (s: State) => Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    const s = loadState();
    try {
      return await fn(s);
    } finally {
      saveState(s);
    }
  });
  chain = run.catch((err) => console.error("[state]", err));
  return run;
}

let designerId: string | undefined;
async function getDesigner(): Promise<string> {
  if (designerId) return designerId;
  const r = await client.users.lookupByEmail({ email: DESIGNER_EMAIL });
  designerId = r.user?.id;
  if (!designerId) throw new Error(`找不到设计师账号：${DESIGNER_EMAIL}`);
  return designerId;
}
let dmChannel: string | undefined;
async function getDm(): Promise<string> {
  if (dmChannel) return dmChannel;
  const r = await client.conversations.open({ users: await getDesigner() });
  dmChannel = r.channel?.id;
  if (!dmChannel) throw new Error("打不开和设计的私信");
  return dmChannel;
}

async function post(channel: string, text: string, blocks: KnownBlock[]): Promise<MsgRef> {
  const m = await client.chat.postMessage({ channel, text, blocks, unfurl_links: false, unfurl_media: false });
  return { channel: m.channel as string, ts: m.ts as string };
}
async function update(ref: MsgRef | undefined, text: string, blocks: KnownBlock[]) {
  if (!ref) return;
  await client.chat.update({ ...ref, text, blocks }).catch((err) => console.error("[update]", err?.data ?? err));
}
async function reply(ref: MsgRef | undefined, text: string) {
  if (!ref) return;
  await client.chat.postMessage({ channel: ref.channel, thread_ts: ref.ts, text }).catch((err) => console.error("[reply]", err));
}

// ---- 查询 ----
const reqOf = (s: State, e?: ReviewEntry) => (e?.pm_req_id ? s.requests[e.pm_req_id] : undefined);
function latestDraft(s: State, wid: string): DraftEntry | undefined {
  const ids = s.reviews![wid]?.drafts ?? [];
  return ids.length ? s.drafts![ids[ids.length - 1]] : undefined;
}
/** 这条需求产品已经答过的 P0（短标题）和答案 */
function answersOf(s: State, wid: string): Map<string, string> {
  const m = new Map<string, string>();
  const reqs = Object.values(s.requests)
    .filter((r) => r.req.work_item_id === wid && r.status === "answered")
    .sort((a, b) => (a.answered_at ?? "").localeCompare(b.answered_at ?? ""));
  for (const r of reqs)
    for (const a of r.answers ?? []) {
      const t = [a.choice, a.note].filter(Boolean).join("；");
      if (t) m.set(a.short, t);
    }
  return m;
}

async function refreshReview(s: State, wid: string) {
  const e = s.reviews![wid];
  if (!e?.msg) return;
  await update(e.msg, e.review.title, reviewBlocks(e, reqOf(s, e), latestDraft(s, wid)));
}
async function refreshDesignerView(s: State, r: ReqEntry) {
  if (r.origin === "review") await refreshReview(s, r.req.work_item_id);
  else if (r.origin !== "followup") await update(r.designer_msg, `发给 ${r.req.pm_name}`, legacyDesignerBlocks(r));
}

async function ledger(s: State, wid: string, fields: Record<string, unknown>, where?: MsgRef) {
  const fallback = s.reviews![wid]?.review.ledger_record_id;
  if (isTest(wid) && !fallback) return;
  try {
    const r = await ledgerUpdate(wid, fields, fallback);
    if (r !== "ok") await reply(where, `台账：${r}`);
  } catch (err) {
    await reply(where, `⚠️ ${String(err)}`);
  }
}

async function postError(s: State, text: string, retry: string) {
  const id = `e${Date.now()}`;
  const msg = await post(await getDm(), `⚠️ ${text}`, errorBlocks(text, id, false));
  s.errors![id] = { id, text, retry, msg };
}

// ---- 发给产品（只在设计点了「发给产品」之后调用）----
async function sendToPm(s: State, e: ReqEntry) {
  const designer = await getDesigner();
  try {
    let pmId = e.pm_user;
    if (!pmId) {
      const u = await client.users.lookupByEmail({ email: e.req.pm_email });
      pmId = u.user?.id;
    }
    if (!pmId) throw new Error(`找不到 ${e.req.pm_email}`);
    e.pm_user = pmId;
    e.status = "sent_to_pm";
    e.sent_at = now();
    e.pm_msg = await post(pmId, e.req.title, pmBlocks(e, designer));
    await refreshDesignerView(s, e);
    if (e.origin === "followup")
      await reply(s.requests[e.parent_id ?? ""]?.answer_msg, `已把补充问题发给 ${e.req.pm_name}：${e.req.questions[0]?.question ?? ""}`);
  } catch (err) {
    e.status = "awaiting_designer";
    await postError(s, `发给 ${e.req.pm_name} 失败：${String(err)}`, `sendpm|${e.req.id}`);
  }
}

// ---- 出稿任务 ----
function queueJob(s: State, job: DraftJob) {
  writeJsonAtomic(join(JOBS, `${job.id}.json`), job);
  const d: DraftEntry = { job, status: "queued" };
  s.drafts![job.id] = d;
  const e = s.reviews![job.work_item_id];
  if (e) (e.drafts ??= []).push(job.id);
  return d;
}
async function announceJob(s: State, d: DraftEntry) {
  d.status_msg = await post(await getDm(), `出稿任务已排队 · ${d.job.req_name}`, draftStatusBlocks(d));
  await refreshReview(s, d.job.work_item_id);
  await ledger(s, d.job.work_item_id, { 阶段: "出稿中", 下一步: `AI 出稿中（${d.job.pages.map((p) => p.name).join("、")}）` }, d.status_msg);
}
function redoJob(old: DraftJob, patch: Partial<DraftJob>): DraftJob {
  return { ...old, ...patch, id: `${old.work_item_id}-${stamp()}`, created_at: new Date().toISOString(), redo_of: old.id };
}
/** 台账里写稿子在哪：Claude Design 画布，或手工出的本地分支 */
function whereText(d: DraftEntry): string {
  if (d.result?.canvas_url ?? d.job.canvas_url) return "Claude Design 画布";
  return `分支 ${d.result?.branch ?? d.job.branch}`;
}
/** 这条需求最近一次出稿用的画布：按答复补出、重出都接着改它 */
function lastCanvas(s: State, wid: string): string | undefined {
  const ids = s.reviews![wid]?.drafts ?? [];
  for (const id of [...ids].reverse()) {
    const d = s.drafts![id];
    const u = d?.result?.canvas_url ?? d?.job.canvas_url;
    if (u && d.status !== "cancelled") return u;
  }
  return undefined;
}

// ---- 轮询：预审结果、异常、旧格式请求 ----
async function ingestReview(s: State, rv: Review) {
  const wid = rv.work_item_id;
  const old = s.reviews![wid];
  const e: ReviewEntry = {
    review: rv,
    muted: old?.muted,
    no_design: old?.no_design,
    drafts: old?.drafts ?? [],
    old_msgs: [...(old?.old_msgs ?? []), ...(old?.msg ? [old.msg] : [])],
    pm_req_id: old?.pm_req_id,
  };
  if (rv.pm_request) {
    const prev = reqOf(s, old);
    if (prev?.status === "awaiting_designer") prev.status = "superseded";
    s.requests[rv.pm_request.id] = { req: rv.pm_request, status: "awaiting_designer", origin: "review" };
    e.pm_req_id = rv.pm_request.id;
  }
  s.reviews![wid] = e;
  if (old?.msg) await update(old.msg, old.review.title, reviewBlocks(old, reqOf(s, old), latestDraft(s, wid), true));
  if (!e.muted) e.msg = await post(await getDm(), rv.title, reviewBlocks(e, reqOf(s, e), latestDraft(s, wid)));
  await autoDraftOnReview(s, wid);
}

async function pollOutbox(s: State) {
  const files = readdirSync(OUTBOX).filter((f) => f.endsWith(".json")).sort();
  for (const f of files) {
    const path = join(OUTBOX, f);
    try {
      const data = JSON.parse(readFileSync(path, "utf8"));
      if (data.kind === "review") await ingestReview(s, data as Review);
      else if (data.kind === "error") {
        const ids: string[] = data.work_item_ids ?? [];
        await postError(s, `${data.title ?? "PRD 预审运行出错"}\n${data.detail ?? ""}`, `task|${ids.join(",")}`);
      } else {
        const req = data as Request;
        if (!s.requests[req.id]) {
          const entry: ReqEntry = { req, status: "awaiting_designer", origin: "legacy" };
          entry.designer_msg = await post(await getDm(), `待你确认：发给 ${req.pm_name}`, legacyDesignerBlocks(entry));
          s.requests[req.id] = entry;
        }
      }
      renameSync(path, join(OUTBOX_DONE, f));
    } catch (err) {
      console.error(`[outbox] ${f} 处理失败`, err);
      renameSync(path, join(OUTBOX_DONE, `${f}.error`));
      await postError(s, `队列文件 ${f} 处理失败：${String(err)}`, `outbox|${f}`);
    }
  }
}

/** 登记手工出的稿子（scripts/link-draft.py 写的结果）：补一个出稿任务记录，之后快审通过、重出都照常走 */
function linkDraft(s: State, r: DraftResult): DraftEntry | undefined {
  const l = r.linked;
  if (!l || !r.branch || !r.worktree) return undefined;
  const job: DraftJob = {
    id: r.job_id,
    work_item_id: l.work_item_id,
    req_name: l.req_name,
    review_id: "",
    report_path: l.report_path ?? "",
    links: l.links ?? {},
    pages: (r.pages ?? []).map((p) => ({ name: p.name, method: p.method, cell: "", variants: 1 })),
    branch: r.branch,
    worktree: r.worktree,
    created_at: new Date().toISOString(),
    attempt: 1,
  };
  const d: DraftEntry = { job, status: "done" };
  s.drafts![job.id] = d;
  const e = s.reviews![job.work_item_id];
  if (e) (e.drafts ??= []).push(job.id);
  return d;
}

/** 补分享页：出稿助手在已有分支上截图、做分享页传分享平台，不改代码 */
async function queueShare(draftId: string, note?: string): Promise<string> {
  return withState(async (s) => {
    const d = s.drafts![draftId];
    if (!d || (d.status !== "done" && d.status !== "approved")) throw new Error("稿子出完之后才能生成分享页");
    // 已有分享页但还没有可操作 demo 的（demo 功能上线前出的），允许再补一次
    const canvas = d.result?.canvas_url ?? d.job.canvas_url;
    // 画布稿随时可以重新导出（设计在画布里改过之后）；代码稿已有分享页和 demo 就不再补
    if (!canvas && d.result?.share_url && d.result?.demo_url) return "这份稿子已经有分享页和 demo 了";
    const pending = Object.entries(s.share_jobs ?? {}).find(([, j]) => j.draft_id === draftId && (j.status === "queued" || j.status === "running"));
    if (pending) return "分享页已经在生成了";
    const id = `${d.job.work_item_id}-share-${stamp()}`;
    const job: DraftJob = {
      ...d.job,
      id,
      mode: "share",
      share_for: draftId,
      pages: d.job.pages.length ? d.job.pages : (d.result?.pages ?? []).map((p) => ({ name: p.name, method: p.method, cell: "", variants: 1 })),
      note: [d.result?.summary, d.job.note, note].filter(Boolean).join("\n"),
      branch: d.result?.branch ?? d.job.branch,
      worktree: d.result?.worktree ?? d.job.worktree,
      ...(canvas ? { canvas_url: canvas } : {}),
      created_at: new Date().toISOString(),
      attempt: 1,
    };
    delete job.feedback;
    delete job.redo_of;
    writeJsonAtomic(join(JOBS, `${id}.json`), job);
    (s.share_jobs ??= {})[id] = { draft_id: draftId, status: "queued", created_at: job.created_at };
    if (canvas) {
      await reply(d.result_msg ?? d.status_msg, "已让出稿助手按画布现在的样子重新导出分享页和 demo，链接不变，好了会回在这里。");
      return "已排队，出稿助手按画布现在的样子重新导出，链接不变";
    }
    await reply(d.result_msg ?? d.status_msg, "已让出稿助手补一份分享页，10 分钟内开始，好了会回在这里。");
    return "已排队，出稿助手 10 分钟内开始截图、做分享页，好了卡片上会出现「打开预览」";
  });
}
/** 补分享页任务的结果：把地址写回原来那次出稿，更新 Slack 消息 */
async function applyShareResult(s: State, r: DraftResult): Promise<boolean> {
  const sj = s.share_jobs?.[r.job_id];
  if (!sj) return false;
  const d = s.drafts![sj.draft_id];
  if (r.status === "ok" && r.share_url) {
    sj.status = "done";
    if (d?.result) {
      d.result.share_url = r.share_url;
      if (r.demo_url) d.result.demo_url = r.demo_url;
      if (!d.result.preview?.url) d.result.preview = { ...(d.result.preview ?? {}), url: r.share_url };
      if (!d.result.screenshots?.length && r.screenshots?.length) d.result.screenshots = r.screenshots;
      await update(d.result_msg, `出稿完成 · ${d.job.req_name}`, draftResultBlocks(d));
      await reply(
        d.result_msg,
        `分享页好了（团队内有链接就能看）：${r.share_url}${r.demo_url ? `\n可操作 demo：${r.demo_url}` : ""}`,
      );
    }
  } else {
    sj.status = "failed";
    sj.error = r.error ?? "没拿到分享页地址";
    await reply(d?.result_msg ?? d?.status_msg, `分享页没生成：${sj.error}`);
  }
  return true;
}

async function pollDrafts(s: State) {
  for (const [id, sj] of Object.entries(s.share_jobs ?? {}))
    if (sj.status === "queued" && existsSync(join(JOBS_RUNNING, `${id}.json`))) sj.status = "running";
  for (const d of Object.values(s.drafts!)) {
    if (d.status === "queued" && existsSync(join(JOBS_RUNNING, `${d.job.id}.json`))) {
      d.status = "running";
      await update(d.status_msg, `AI 正在出稿 · ${d.job.req_name}`, draftStatusBlocks(d));
      await refreshReview(s, d.job.work_item_id);
    }
  }
  for (const f of readdirSync(RESULTS).filter((f) => f.endsWith(".json"))) {
    const path = join(RESULTS, f);
    let r: DraftResult;
    try {
      r = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      continue; // 可能还没写完
    }
    renameSync(path, join(RESULTS_DONE, f));
    if (await applyShareResult(s, r)) continue;
    let d: DraftEntry | undefined = s.drafts![r.job_id];
    if (!d && r.linked) d = linkDraft(s, r);
    if (!d) {
      console.error(`[draft] 结果 ${f} 找不到对应任务`);
      continue;
    }
    d.result = r;
    d.status = r.status === "ok" ? "done" : "failed";
    const ch = await getDm();
    const shots = (r.screenshots ?? []).filter((p) => existsSync(p)).slice(0, 4);
    if (shots.length) {
      await client.files
        .uploadV2({
          channel_id: ch,
          initial_comment: `${d.job.req_name} · 出稿截图`,
          file_uploads: shots.map((p) => ({ file: p, filename: basename(p) })),
        })
        .then(() => (d.shots_uploaded = true))
        .catch((err) => console.error("[upload]", err?.data ?? err));
    }
    d.result_msg = await post(ch, `${r.status === "ok" ? "出稿完成" : "出稿失败"} · ${d.job.req_name}`, draftResultBlocks(d));
    if (shots.length && !d.shots_uploaded)
      await reply(
        d.result_msg,
        `截图没能传到 Slack（机器人还没有 files:write 权限），在本机这个文件夹：\n\`${dirname(shots[0])}\``,
      );
    await update(d.status_msg, d.job.req_name, draftStatusBlocks(d));
    await refreshReview(s, d.job.work_item_id);
    if (r.status === "ok")
      await ledger(s, d.job.work_item_id, { 阶段: "待快审", 下一步: `AI 稿已出，等快审（${whereText(d)}）` }, d.result_msg);
  }
}

// ---- 看板「关联已有的稿子」：手工让 AI 出的稿子挂到需求上 ----
// 机器人读不了 ~/Documents，所以分支、路径由设计填；出完的写一份带 linked 的结果文件，和 scripts/link-draft.py 走同一条路
type LinkInput = { status?: string; branch?: string; worktree?: string; url?: string; summary?: string };
function linkBase(wid: string, input: LinkInput) {
  const branch = (input.branch ?? "").trim();
  if (!/^[\w.\/-]+$/.test(branch)) throw new Error("分支名不对，例如 claude/member-points-draft-a76f62");
  let wt = (input.worktree ?? "").trim().replace(/^~(?=\/)/, process.env.HOME ?? "~");
  if (wt && !wt.startsWith("/")) throw new Error("worktree 路径要写完整，例如 ~/Projects/design-system/.claude/worktrees/xxx");
  if (!wt) wt = join(DRAFT_ROOT, `${basename(DESIGN_REPO)}-draft-${wid}`);
  const url = (input.url ?? "").trim();
  if (url && !/^https?:\/\//.test(url)) throw new Error("链接要以 http 开头");
  const it = (readShadow()?.items[wid] ?? {}) as Record<string, any>;
  const rv = loadState().reviews![wid]?.review;
  const name = String(it.name ?? rv?.req_name ?? wid);
  const links = rv?.links ?? {
    ...(it.report_doc_url ? { report_doc: it.report_doc_url } : {}),
    ...(it.pm_doc_url ? { pm_doc: it.pm_doc_url } : {}),
    ...(it.prd_url ? { prd: it.prd_url } : {}),
    ...(meegleUrl(wid) ? { meegle: meegleUrl(wid) } : {}),
  };
  return { branch, wt, url, name, links, report: String(rv?.report_path ?? it.report ?? "") };
}
async function linkFromBoard(wid: string, input: LinkInput): Promise<string> {
  const b = linkBase(wid, input);
  const id = `${wid}-linked-${stamp()}`;
  const summary = (input.summary ?? "").trim();
  if (input.status === "running") {
    await withState(async (s) => {
      const job: DraftJob = {
        id, work_item_id: wid, req_name: b.name, review_id: "", report_path: b.report, links: b.links,
        pages: [], ...(summary ? { note: summary } : {}), branch: b.branch, worktree: b.wt, created_at: new Date().toISOString(), attempt: 1,
      };
      const d: DraftEntry = { job, status: "running" };
      s.drafts![id] = d;
      const e = s.reviews![wid];
      if (e) (e.drafts ??= []).push(id);
      d.status_msg = await post(await getDm(), `出稿中（手动关联）· ${b.name}`, draftStatusBlocks(d));
      await refreshReview(s, wid);
      await ledger(s, wid, { 阶段: "出稿中", 下一步: `AI 出稿中（手动，分支 ${b.branch}）` }, d.status_msg);
    });
    return "已关联，卡片进了「AI 出稿中」；出完后在卡片上点「已出完，待快审」";
  }
  writeJsonAtomic(join(RESULTS, `${id}.json`), {
    job_id: id,
    status: "ok",
    linked: { work_item_id: wid, req_name: b.name, report_path: b.report, links: b.links },
    branch: b.branch,
    worktree: b.wt,
    summary: summary || "手动关联的 AI 稿",
    pages: [],
    ...(b.url ? { share_url: b.url, preview: { url: b.url } } : {}),
    finished_at: new Date().toISOString(),
  });
  await poll();
  return "已关联，Slack 里会收到「出稿完成」消息，快审通过、重出照常用";
}
/** 手动关联、还在出的稿子出完了：写结果文件，后面和自动出稿一样 */
async function linkDone(id: string, text?: string): Promise<string> {
  const d = loadState().drafts![id];
  if (!d || d.status !== "running") throw new Error("这份稿子已经不是出稿中了");
  const t = (text ?? "").trim();
  const url = t.match(/https?:\/\/\S+/)?.[0];
  const summary = (url ? t.replace(url, "") : t).trim();
  writeJsonAtomic(join(RESULTS, `${id}.json`), {
    job_id: id,
    status: "ok",
    branch: d.job.branch,
    worktree: d.job.worktree,
    summary: summary || d.job.note || "手动关联的 AI 稿",
    pages: [],
    ...(url ? { share_url: url, preview: { url } } : {}),
    finished_at: new Date().toISOString(),
  });
  await poll();
  return "已标记出完，等你快审";
}

// ---- 往后排：台账改暂停、记周报；Meegle 评论和设计排期进 meegle-ops/ 队列，写完私信结果 ----
type PostponeInput = { start?: string; end?: string; to?: string; from?: string; days?: number; comment?: string; meegleComment?: boolean; meegleSchedule?: boolean };
async function postponeFromBoard(wid: string, input: PostponeInput): Promise<string> {
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  if (!ymd.test(input.start ?? "") || !ymd.test(input.end ?? "") || input.end! < input.start!) throw new Error("开始、结束日期不对");
  const md = (x: string) => `${Number(x.slice(5, 7))}.${x.slice(8, 10)}`;
  const msg = await withState(async (s) => {
    const it = (readShadow()?.items[wid] ?? {}) as Record<string, any>;
    const rv = s.reviews![wid];
    const name = String(it.name ?? rv?.review.req_name ?? wid);
    const pmEmail: string | undefined =
      it.pm_email ?? rv?.review.pm?.email ?? Object.values(s.requests).find((q) => q.req.work_item_id === wid)?.req.pm_email;
    const days = Math.max(0.5, Number(input.days) || 1);
    // 只有真实的 Meegle 需求（数字编号）才写 Meegle；测试数据不写
    const wantMeegle = /^\d+$/.test(wid) && (input.meegleComment || input.meegleSchedule);
    const opId = `${wid}-${stamp()}`;
    if (wantMeegle) {
      const op: MeegleOp = {
        id: opId,
        work_item_id: wid,
        req_name: name,
        ...(input.meegleComment && input.comment?.trim() ? { comment: { content: input.comment.trim(), ...(pmEmail ? { mention_email: pmEmail } : {}) } } : {}),
        ...(input.meegleSchedule ? { schedule: { node: "state_1", start: input.start!, end: input.end!, points: days, owner_email: DESIGNER_EMAIL } } : {}),
        created_at: new Date().toISOString(),
      };
      writeJsonAtomic(join(MEEGLE_OPS, `${opId}.json`), op);
    }
    const to = input.to && ymd.test(input.to) ? input.to : undefined;
    (s.postpones ??= {})[wid] = {
      at: new Date().toISOString(),
      ...(input.from ? { from_iteration: input.from } : {}),
      ...(to ? { to_iteration: to } : {}),
      start: input.start!,
      end: input.end!,
      days,
      ...(input.comment ? { comment: input.comment } : {}),
      ...(wantMeegle ? { op_id: opId } : {}),
      meegle: wantMeegle ? "queued" : "skip",
    };
    patchShadow(s, wid, { postponed: { to_iteration: to ?? null, start: input.start, end: input.end } });
    const next = `设计往后排${to ? `到 ${md(to)} 迭代` : ""}，预估 ${md(input.start!)}～${md(input.end!)}`;
    await ledger(s, wid, { 阶段: "暂停", 下一步: next }, rv?.msg);
    logEvent({ type: "postponed", work_item_id: wid, req_name: name, from: input.from, to, start: input.start, end: input.end });
    await refreshReview(s, wid);
    return wantMeegle
      ? `已往后排，台账改为暂停；Meegle 评论和排期正在写，好了 Slack 告诉你`
      : `已往后排，台账改为暂停${/^\d+$/.test(wid) ? "（这次没写 Meegle）" : "（测试数据不写 Meegle）"}`;
  });
  kickMeegle();
  return msg;
}
async function unpostpone(wid: string): Promise<string> {
  return withState(async (s) => {
    const p = s.postpones?.[wid];
    if (!p) return "这条没有往后排";
    delete s.postpones![wid];
    patchShadow(s, wid, { postponed: null });
    const e = s.reviews![wid];
    const it = (readShadow()?.items[wid] ?? {}) as Record<string, any>;
    const p0: string[] = e ? e.review.p0.map((x) => x.short) : (it.p0 ?? []);
    const pending = p0.some((x) => !answersOf(s, wid).has(x));
    const stage = (e?.review.prd_type ?? it.prd_type) === "技术方案型" ? "等补操作层" : pending ? "等产品答复" : "可出稿";
    await ledger(s, wid, { 阶段: stage, 下一步: "恢复到本迭代处理" }, e?.msg);
    logEvent({ type: "unpostponed", work_item_id: wid, req_name: e?.review.req_name ?? it.name });
    return `已恢复，台账改为${stage}${p.meegle === "done" ? "；Meegle 上的评论和排期没有撤回，需要的话自己改" : ""}`;
  });
}
/** Meegle 回写的结果：更新往后排记录，私信你 */
async function pollMeegle(s: State) {
  for (const f of readdirSync(MEEGLE_RESULTS).filter((x) => x.endsWith(".json"))) {
    const path = join(MEEGLE_RESULTS, f);
    let r: MeegleOpResult;
    try {
      r = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    renameSync(path, join(MEEGLE_RESULTS_DONE, f));
    const entry = Object.entries(s.postpones ?? {}).find(([, p]) => p.op_id === r.id);
    const wid = entry?.[0] ?? r.id.replace(/-\d{14}$/, "");
    if (entry) {
      entry[1].meegle = r.status === "ok" ? "done" : "failed";
      if (r.status !== "ok") entry[1].meegle_error = r.error ?? [r.comment, r.schedule].filter((x) => x && x !== "ok").join("；");
    }
    const url = meegleUrl(wid) ?? "";
    const parts = [r.comment && `评论${r.comment === "ok" ? "已发" : `没发上（${r.comment}）`}`, r.schedule && `设计排期${r.schedule === "ok" ? "已填" : `没填上（${r.schedule}）`}`].filter(Boolean).join("，");
    await post(await getDm(), `往后排 · Meegle ${r.status === "ok" ? "已写好" : "没写全"}`, [
      { type: "section", text: { type: "mrkdwn", text: `*往后排 · ${r.status === "ok" ? "Meegle 已写好" : "⚠️ Meegle 没写全"}*\n${parts || r.error || ""}${url ? `\n<${url}|在 Meegle 里看>` : ""}` } },
    ]).catch((err) => console.error("[meegle] 私信失败", err));
  }
}

async function poll() {
  await withState(async (s) => {
    flushPatches(s);
    await pollOutbox(s);
    await pollDrafts(s);
    await pollMeegle(s);
  });
  kickMeegle();
  kickRunner("定时检查");
}

// ---- 链接按钮也会发事件，只需确认收到 ----
app.action(/^open_link/, async ({ ack }) => {
  await ack();
});

// ---- 预审结果：开始出稿 ----
app.action<BlockAction<ButtonAction>>("draft_start", async ({ ack, action, body }) => {
  await ack();
  const s = loadState();
  const e = s.reviews![action.value ?? ""];
  if (!e) return;
  const answered = new Set(answersOf(s, e.review.work_item_id).keys());
  await client.views.open({ trigger_id: body.trigger_id, view: draftModal(e, answered, { wid: e.review.work_item_id }) });
});

// ---- 产品答复后：按答复出稿 ----
app.action<BlockAction<ButtonAction>>("draft_answers", async ({ ack, action, body }) => {
  await ack();
  const s = loadState();
  const r = s.requests[action.value ?? ""];
  if (!r) return;
  const wid = r.req.work_item_id;
  const e = s.reviews![wid];
  if (!e) {
    await withState(async () => reply(r.answer_msg, "这条需求还没有机器人发的预审结果（是改版前的请求），等下次预审后从预审消息里「开始出稿」。"));
    return;
  }
  const answered = new Set(answersOf(s, wid).keys());
  await client.views.open({ trigger_id: body.trigger_id, view: draftModal(e, answered, { wid, req: r.req.id }) });
});

app.view<ViewSubmitAction>("draft_submit", async ({ ack, view }) => {
  const meta = JSON.parse(view.private_metadata) as { wid: string; req?: string };
  const v = view.state.values;
  const picked = new Set<number>();
  const compare = new Set<number>();
  for (const [bid, block] of Object.entries(v)) {
    const sel = block.pick?.selected_options ?? [];
    for (const o of sel) (bid === "compare" ? compare : picked).add(Number(o.value));
  }
  if (!picked.size) {
    const first = Object.keys(v).find((k) => k.startsWith("pages")) ?? "pages0";
    await ack({ response_action: "errors", errors: { [first]: "至少勾一页" } });
    return;
  }
  await ack();
  const note = v.note?.v?.value ?? undefined;
  await withState(async (s) => {
    if (s.reviews![meta.wid]) await announceJob(s, queueDraft(s, meta.wid, [...picked], compare, note));
  });
});

// ---- 出稿：Slack 弹框和看板「一键出稿」共用 ----
function queueDraft(s: State, wid: string, picked: number[], compare: Set<number>, note?: string): DraftEntry {
  const r = s.reviews![wid].review;
  const answers = [...answersOf(s, wid)].map(([short, answer]) => ({ short, answer }));
  const job: DraftJob = {
    id: `${wid}-${stamp()}`,
    work_item_id: wid,
    req_name: r.req_name,
    review_id: r.id,
    report_path: r.report_path,
    links: r.links,
    pages: [...picked].sort((a, b) => a - b).map((i) => {
      const p = r.pages[i];
      return { name: p.name, method: normMethod(p.method), cell: p.cell, system: p.system, variants: isDeep(p) && compare.has(i) ? 3 : 1 };
    }),
    ...(answers.length ? { answers } : {}),
    ...(note ? { note } : {}),
    ...(lastCanvas(s, wid) ? { canvas_url: lastCanvas(s, wid) } : {}),
    branch: `design-draft/${wid}`,
    worktree: join(DRAFT_ROOT, `${basename(DESIGN_REPO)}-draft-${wid}`),
    created_at: new Date().toISOString(),
    attempt: 1,
  };
  return queueJob(s, job);
}
/**
 * 默认勾选，和 Slack 弹框一致：能出的页都出，「不介入」页不出（研发可自己出），深度介入页出 2～3 版对比，被没答的 P0 卡住的不出。
 * 之前出过稿、这次有产品答复解锁的页面，只出解锁的这些。
 */
function defaultPlan(s: State, wid: string) {
  const e = s.reviews![wid];
  if (!e) return undefined;
  const answered = new Set(answersOf(s, wid).keys());
  const rows = e.review.pages.map((p, i) => ({ p, i, st: pageState(p, answered) }));
  const ok = rows.filter((x) => x.st === "ok");
  const unlocked = ok.filter((x) => x.p.blocked_by?.length);
  const draftedBefore = (e.drafts ?? []).some((id) => s.drafts![id] && s.drafts![id].status !== "cancelled");
  const pick = draftedBefore && unlocked.length ? unlocked : ok.filter((x) => !x.p.cell.includes("不介入"));
  return {
    e,
    pick,
    compare: new Set(pick.filter((x) => isDeep(x.p)).map((x) => x.i)),
    onlyUnlocked: draftedBefore && unlocked.length > 0,
    blocked: rows.filter((x) => x.st === "blocked").map((x) => `${x.p.name}：等 P0「${x.p.blocked_by!.filter((b) => !answered.has(b)).join("」「")}」`),
    skip: rows.filter((x) => x.st === "skip").map((x) => `${x.p.name}（${x.p.method}${x.p.reason ? `，${x.p.reason}` : ""}）`),
    noDev: ok.filter((x) => x.p.cell.includes("不介入") && !pick.includes(x)).map((x) => x.p.name),
  };
}
/** 看板一键出稿；没有页面清单的旧需求先重新预审，预审结果一到就自动出稿 */
async function oneClickDraft(wid: string, note?: string): Promise<string> {
  return withState(async (s) => {
    const live = (s.reviews![wid]?.drafts ?? []).map((id) => s.drafts![id]).find((d) => d && (d.status === "queued" || d.status === "running"));
    if (live) return "这条已经在出稿了";
    const plan = defaultPlan(s, wid);
    if (!plan) {
      const r = patchShadow(s, wid, { force_review: true });
      if (r === "test") return "测试需求没有页面清单，也不写 state.json";
      (s.auto_draft ??= {})[wid] = { at: new Date().toISOString(), ...(note ? { note } : {}) };
      const how = r === "queued" ? "定时预审正在跑，这一轮跑完就会重跑这条" : kickReview(wid);
      return `已安排重新预审（${how}），预审结果一到就按默认勾选自动出稿`;
    }
    if (!plan.pick.length) throw new Error("现在没有默认要出的页面，去 Slack 里自己勾选");
    const d = queueDraft(s, wid, plan.pick.map((x) => x.i), plan.compare, note);
    await announceJob(s, d);
    return `已排队出稿 ${d.job.pages.length} 页，出稿助手 10 分钟内领取`;
  });
}
/** 预审结果到了，之前在看板上点过「一键出稿」的旧需求自动出稿 */
async function autoDraftOnReview(s: State, wid: string) {
  const want = s.auto_draft?.[wid];
  if (!want) return;
  delete s.auto_draft![wid];
  const plan = defaultPlan(s, wid);
  const where = s.reviews![wid]?.msg;
  if (!plan?.pick.length) {
    await reply(where, "你在看板上点过「一键出稿」，但这次预审没有能直接出的页面（见上面被卡住的页），先处理 P0。");
    return;
  }
  const d = queueDraft(s, wid, plan.pick.map((x) => x.i), plan.compare, want.note);
  await announceJob(s, d);
  await reply(where, `你在看板上点过「一键出稿」，已按默认勾选自动出稿 ${d.job.pages.length} 页。`);
}

// ---- 下面这些操作 Slack 按钮和本机看板共用，返回一句给人看的结果 ----
async function cancelDraft(id: string): Promise<string> {
  return withState(async (s) => {
    const d = s.drafts![id];
    if (!d || d.status !== "queued") return "这个出稿任务已经不在排队了";
    const f = join(JOBS, `${d.job.id}.json`);
    if (!existsSync(f)) {
      await reply(d.status_msg, "出稿助手已经领走了，取消不了，等它出完吧。");
      return "出稿助手已经领走了，取消不了，等它出完吧";
    }
    renameSync(f, join(JOBS_DONE, `${d.job.id}.cancelled.json`));
    d.status = "cancelled";
    await update(d.status_msg, "已取消出稿", draftStatusBlocks(d));
    await refreshReview(s, d.job.work_item_id);
    return "已取消出稿";
  });
}
async function redoDraft(id: string, fb: string): Promise<string> {
  return withState(async (s) => {
    const old = s.drafts![id];
    if (!old || old.status !== "done") return "这份稿子已经处理过了";
    old.status = "redone";
    await update(old.result_msg, old.job.req_name, draftResultBlocks(old));
    const canvas = old.result?.canvas_url ?? old.job.canvas_url;
    const job = redoJob(old.job, {
      feedback: fb,
      attempt: 1,
      branch: old.result?.branch ?? old.job.branch,
      worktree: old.result?.worktree ?? old.job.worktree,
      ...(canvas ? { canvas_url: canvas } : {}),
    });
    await announceJob(s, queueJob(s, job));
    return "已按你的意见重新排队出稿";
  });
}
async function retryDraft(id: string): Promise<string> {
  return withState(async (s) => {
    const old = s.drafts![id];
    if (!old || old.status !== "failed") return "这个任务已经不是失败状态了";
    old.status = "redone";
    await update(old.result_msg, old.job.req_name, draftResultBlocks(old));
    await announceJob(s, queueJob(s, redoJob(old.job, { attempt: old.job.attempt + 1, redo_of: old.job.redo_of })));
    return "已重新排队出稿";
  });
}

app.action<BlockAction<ButtonAction>>("draft_cancel", async ({ ack, action }) => {
  await ack();
  await cancelDraft(action.value ?? "");
});

// ---- 出稿完成：快审通过 / 重出 / 打开预览 ----
async function approve(id: string, stage: "待过稿" | "已完成"): Promise<string> {
  return withState(async (s) => {
    const d = s.drafts![id];
    if (!d || d.status !== "done") return "这份稿子已经处理过了";
    d.status = "approved";
    d.stage = stage;
    d.approved_at = now();
    await update(d.result_msg, `快审通过 · ${d.job.req_name}`, draftResultBlocks(d));
    await refreshReview(s, d.job.work_item_id);
    const branch = d.result?.branch ?? d.job.branch;
    const where = whereText(d);
    await ledger(
      s,
      d.job.work_item_id,
      { 阶段: stage, 下一步: stage === "已完成" ? `快审通过，已完成（${where}）` : `快审通过，待和产品、研发过稿（${where}）` },
      d.result_msg,
    );
    logEvent({ type: "draft_approved", work_item_id: d.job.work_item_id, req_name: d.job.req_name, stage, branch, job_id: id });
    return stage === "已完成" ? "快审通过，已标记完成" : "快审通过，台账改为待过稿";
  });
}
app.action<BlockAction<ButtonAction>>("draft_approve", async ({ ack, action }) => {
  await ack();
  await approve(action.value ?? "", "待过稿");
});
app.action<BlockAction<OverflowAction>>("draft_more", async ({ ack, action, body }) => {
  await ack();
  const [cmd, id] = action.selected_option.value.split("|");
  if (cmd === "approve_done") await approve(id, "已完成");
  if (cmd === "tweak") {
    const d = loadState().drafts![id];
    if (d?.result) await client.views.open({ trigger_id: body.trigger_id, view: tweakModal(d) });
  }
  if (cmd === "local") {
    const d = loadState().drafts![id];
    if (d?.result) await client.views.open({ trigger_id: body.trigger_id, view: previewModal(d) });
  }
  if (cmd === "reshare") await queueShare(id).catch((err) => console.error("[reshare]", err));
});
app.action<BlockAction<ButtonAction>>("draft_redo", async ({ ack, action, body }) => {
  await ack();
  await client.views.open({ trigger_id: body.trigger_id, view: redoModal(action.value ?? "") });
});
app.view<ViewSubmitAction>("redo_submit", async ({ ack, view }) => {
  await ack();
  await redoDraft(view.private_metadata, view.state.values.fb?.v?.value ?? "");
});
app.action<BlockAction<ButtonAction>>("draft_preview", async ({ ack, action, body }) => {
  await ack();
  const d = loadState().drafts![action.value ?? ""];
  if (d?.result) await client.views.open({ trigger_id: body.trigger_id, view: previewModal(d) });
});
app.action<BlockAction<ButtonAction>>("draft_retry", async ({ ack, action }) => {
  await ack();
  await retryDraft(action.value ?? "");
});

// ---- 预审结果：发给产品（先预览，可删改）----
app.action<BlockAction<ButtonAction>>(/^(send_pm|approve)$/, async ({ ack, action, body }) => {
  await ack();
  const e = loadState().requests[action.value ?? ""];
  if (!e || e.status !== "awaiting_designer") return;
  await client.views.open({ trigger_id: body.trigger_id, view: sendPmModal(e.req) });
});
app.view<ViewSubmitAction>("send_pm_submit", async ({ ack, view }) => {
  const v = view.state.values;
  const s0 = loadState();
  const e0 = s0.requests[view.private_metadata];
  if (!e0) return ack();
  const questions = e0.req.questions
    .map((q, i) => {
      const text = v[`q${i}`]?.v?.value?.trim();
      const opts = (v[`o${i}`]?.v?.value ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
      return text ? { short: q.short, question: text, ...(opts.length ? { options: opts } : {}) } : null;
    })
    .filter((q): q is NonNullable<typeof q> => q !== null);
  if (!questions.length) {
    await ack({ response_action: "errors", errors: { q0: "至少留一条问题；一条都不想问就在「⋯」里选「这次不发给产品」" } });
    return;
  }
  await ack();
  await withState(async (s) => {
    const e = s.requests[view.private_metadata];
    if (!e || e.status !== "awaiting_designer") return;
    e.req.questions = questions;
    e.req.title = e.req.title.replace(/有 \d+ 处/, `有 ${questions.length} 处`);
    await sendToPm(s, e);
  });
});
async function decline(id: string) {
  await withState(async (s) => {
    const e = s.requests[id];
    if (!e || e.status !== "awaiting_designer") return;
    e.status = "declined";
    await refreshDesignerView(s, e);
  });
}
app.action<BlockAction<ButtonAction>>("decline", async ({ ack, action }) => {
  await ack();
  await decline(action.value ?? "");
});

// ---- 预审结果「⋯」：重新预审 / 不需要设计 / 不再提醒 / 这次不发 ----
app.action<BlockAction<OverflowAction>>("review_more", async ({ ack, action }) => {
  await ack();
  const [cmd, arg] = action.selected_option.value.split("|");
  if (cmd === "decline") return decline(arg);
  await reviewCommand(cmd, arg);
});
/** 重新预审 / 不需要设计 / 恢复 / 不再提醒 / 恢复提醒。机器人上线前预审的需求没有预审消息，也能重新预审和标记不需要设计。 */
async function reviewCommand(cmd: string, wid: string): Promise<string> {
  return withState(async (s) => {
    const e = s.reviews![wid];
    const where = e?.msg;
    const item = readShadow()?.items[wid] as Record<string, any> | undefined;
    if (!e && !item) return "找不到这条需求";
    if (cmd === "force") {
      const r = patchShadow(s, wid, { force_review: true });
      const note =
        r === "test"
          ? "测试需求，不写 state.json。"
          : r === "queued"
            ? "已安排重新预审：定时预审正在跑，这一轮跑完（通常 10～20 分钟）就会重跑这条。"
            : `已安排重新预审：${kickReview(wid)}。`;
      await reply(where, note);
      return note;
    }
    if (cmd === "nodesign" || cmd === "undesign") {
      const on = cmd === "nodesign";
      if (e) e.no_design = on;
      patchShadow(s, wid, { no_design: on ? true : null });
      if (e) await refreshReview(s, wid);
      if (on) {
        await ledger(s, wid, { 阶段: "暂停", 下一步: "设计标记：不需要设计" }, where);
        logEvent({ type: "no_design", work_item_id: wid, req_name: e?.review.req_name ?? item?.name });
        return "已标记不需要设计，台账改为暂停";
      }
      const p0: string[] = e ? e.review.p0.map((p) => p.short) : (item?.p0 ?? []);
      const pending = p0.some((p) => !answersOf(s, wid).has(p));
      const type = e?.review.prd_type ?? item?.prd_type;
      const stage = type === "技术方案型" ? "等补操作层" : pending ? "等产品答复" : "可出稿";
      await ledger(s, wid, { 阶段: stage, 下一步: e?.review.next_step ?? "设计恢复：需要设计" }, where);
      return `已恢复，台账改为${stage}`;
    }
    if (cmd === "mute" || cmd === "unmute") {
      if (!e) return "这条还没有机器人发的预审消息，不用设置";
      e.muted = cmd === "mute";
      await refreshReview(s, wid);
      return e.muted ? "以后这条的预审结果不再私信你（台账照常更新）" : "已恢复私信提醒";
    }
    return "不认识这个操作";
  });
}

// ---- 催一下：只从看板发起，设计看过、改过话术才发 ----
async function permalink(ref: MsgRef): Promise<string | undefined> {
  const r = await client.chat.getPermalink({ channel: ref.channel, message_ts: ref.ts });
  return r.permalink;
}
const dayOf = (t?: unknown) => {
  const m = typeof t === "string" ? t.match(/\d{4}[-/](\d{1,2})[-/](\d{1,2})/) : null;
  return m ? `${Number(m[1])} 月 ${Number(m[2])} 日` : "";
};
function nudgeText(name: string, at: unknown, req: string, shorts: string[], where: string) {
  const day = dayOf(at);
  return [
    `Hi ${name}，${day ? `${day}发你的` : "之前发你的"}「${req}」设计问题还有 ${shorts.length} 处没收到答复，${shorts.length > 1 ? "这几处" : "这一处"}定了设计才能出稿：`,
    ...shorts.map((x) => `• ${x}`),
    where,
    "方便的话这两天帮忙看一下，谢谢～",
  ]
    .filter(Boolean)
    .join("\n");
}
async function nudgeTarget(s: State, wid: string): Promise<{ pmId?: string; pmName: string; text: string }> {
  const q = Object.values(s.requests)
    .filter((r) => r.req.work_item_id === wid && r.status === "sent_to_pm" && (isTest(wid) || !isTest(r.req.id)))
    .sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""))[0];
  if (q) {
    const pmId = q.pm_user ?? (await client.users.lookupByEmail({ email: q.req.pm_email })).user?.id;
    const link = q.pm_msg ? await permalink(q.pm_msg).catch(() => undefined) : undefined;
    const where = link ? `答复入口在这条消息里，点「逐条回复」就行：${link}` : q.req.doc_url ? `问题和选项在这份文档：${q.req.doc_url}` : "";
    return { pmId, pmName: q.req.pm_name, text: nudgeText(q.req.pm_name, q.sent_at, q.req.req_name, q.req.questions.map((x) => x.short), where) };
  }
  const it = readShadow()?.items[wid] as Record<string, any> | undefined;
  if (!it?.pm_email) throw new Error("这条需求没有记录产品是谁");
  const u = await client.users.lookupByEmail({ email: String(it.pm_email) });
  // 「张三 (Zhang San)」这种只取前面的称呼
  const name = (u.user?.profile?.display_name || u.user?.real_name || String(it.pm_email).split("@")[0]).replace(/\s*[（(].*$/, "");
  const shorts: string[] = it.pm_p0_requested ?? it.p0 ?? [];
  const where = it.pm_doc_url ? `问题和选项都在这份文档里，直接在文档里回复就行：${it.pm_doc_url}` : "";
  return { pmId: u.user?.id, pmName: name, text: nudgeText(name, it.pm_requested_at, String(it.name ?? wid), shorts, where) };
}
// ---- 重新发给产品：机器人上线前用旧工作流发的问题，产品只收到文档链接、没有答复表单 ----
/** 从产品版文档（pm-doc-<id>.xml）的 P0 表里取「要定什么」和「为什么要先定」 */
function pmDocQuestions(wid: string): { what: string; why: string }[] {
  const f = join(BASE, `pm-doc-${wid}.xml`);
  if (!existsSync(f)) return [];
  const xml = readFileSync(f, "utf8");
  const start = xml.search(/<h2>P0/);
  if (start < 0) return [];
  const table = xml.slice(start, xml.indexOf("</table>", start));
  const strip = (x: string) => x.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
  const out: { what: string; why: string }[] = [];
  for (const m of table.matchAll(/<tr><td>\d+<\/td><td>([\s\S]*?)<\/td><td>[\s\S]*?<\/td><td>([\s\S]*?)<\/td>/g))
    out.push({ what: strip(m[1]), why: strip(m[2]) });
  return out;
}
async function resendTarget(wid: string) {
  const it = readShadow()?.items[wid] as Record<string, any> | undefined;
  if (!it?.pm_email) throw new Error("这条需求没有记录产品是谁");
  const shorts: string[] = (Array.isArray(it.p0) && it.p0.length ? it.p0 : it.pm_p0_requested) ?? [];
  if (!shorts.length) throw new Error("这条需求现在没有要问产品的 P0");
  const u = await client.users.lookupByEmail({ email: String(it.pm_email) });
  const name = (u.user?.profile?.display_name || u.user?.real_name || String(it.pm_email).split("@")[0]).replace(/\s*[（(].*$/, "");
  return { it, shorts, name, pmId: u.user?.id };
}
/** 可编辑的草稿：每段一个问题；【】里是 P0 标题（对台账用），「- 」开头的行是选项 */
async function resendPreview(wid: string): Promise<{ to: string; text: string }> {
  const { shorts, name } = await resendTarget(wid);
  const doc = pmDocQuestions(wid);
  // P0 标题和文档里的问题不一定一一对应（文档可能是旧版），按字面相似度配对
  const grams = (x: string) => {
    const t = x.replace(/[\s，。、：:？?（）()「」]/g, "");
    return new Set(Array.from({ length: Math.max(t.length - 1, 1) }, (_, k) => t.slice(k, k + 2)));
  };
  const sim = (a: string, b: string) => {
    const A = grams(a);
    const B = grams(b);
    let n = 0;
    for (const g of A) if (B.has(g)) n++;
    return n / Math.max(Math.min(A.size, B.size), 1);
  };
  const blocks = shorts.map((short) => {
    const best = doc.map((d) => ({ d, v: Math.max(sim(short, d.what), sim(short, d.why) * 0.8) })).sort((x, y) => y.v - x.v)[0];
    const q = best && best.v >= 0.35 ? best.d : undefined;
    const what = q?.what ? (/[？?]$/.test(q.what) ? q.what : `${q.what}？`) : `${short}？`;
    return [`【${short}】`, what, ...(q?.why ? [`（${q.why}）`] : [])].join("\n");
  });
  return { to: name, text: blocks.join("\n\n") };
}
function parseQuestions(text: string): Question[] {
  return text
    .split(/\n\s*\n/)
    .map((b) => b.split("\n").map((l) => l.trim()).filter(Boolean))
    .filter((ls) => ls.length)
    .map((ls) => {
      const head = ls[0].match(/^【(.+)】$/);
      const body = head ? ls.slice(1) : ls;
      const options = body.filter((l) => /^[-・•]\s*/.test(l)).map((l) => l.replace(/^[-・•]\s*/, "")).filter(Boolean);
      const question = body.filter((l) => !/^[-・•]\s*/.test(l)).join("\n");
      return { short: head?.[1] ?? trunc(question.replace(/\s+/g, ""), 14), question, ...(options.length ? { options } : {}) };
    })
    .filter((q) => q.question);
}
async function resendToPm(wid: string, text: string): Promise<string> {
  const questions = parseQuestions(text);
  if (!questions.length) throw new Error("至少留一个问题");
  return withState(async (s) => {
    const { it, name, pmId } = await resendTarget(wid);
    const req: Request = {
      id: `${wid}-resend-${stamp()}`,
      work_item_id: wid,
      req_name: String(it.name ?? wid),
      pm_name: name,
      pm_email: String(it.pm_email),
      title: `${it.name ?? wid}：PRD 有 ${questions.length} 处要先定，才能出设计稿`,
      doc_url: String(it.pm_doc_url ?? it.report_doc_url ?? it.prd_url ?? ""),
      questions,
    };
    const e: ReqEntry = { req, status: "awaiting_designer", origin: "legacy", ...(pmId ? { pm_user: pmId } : {}) };
    s.requests[req.id] = e;
    await sendToPm(s, e);
    if (e.status !== "sent_to_pm") throw new Error(`没发出去，Slack 私信里有报错，可以点「重试」`);
    return `已发给 ${name}，产品点「逐条回复」就能答，答复会自动回填`;
  });
}
async function nudge(wid: string, text: string): Promise<string> {
  return withState(async (s) => {
    const t = await nudgeTarget(s, wid);
    if (!t.pmId) throw new Error(`Slack 上找不到 ${t.pmName}`);
    await client.chat.postMessage({ channel: t.pmId, text, unfurl_links: false, unfurl_media: false });
    (s.nudges ??= {})[wid] = [...(s.nudges[wid] ?? []), { at: new Date().toISOString(), to: t.pmName }];
    return `已私信 ${t.pmName}`;
  });
}

// ---- 产品点「逐条回复」→ 按问题生成的表单 ----
app.action<BlockAction<ButtonAction>>("reply", async ({ ack, action, body }) => {
  await ack();
  const e = loadState().requests[action.value ?? ""];
  if (!e) return;
  await client.views.open({ trigger_id: body.trigger_id, view: replyModal(e) });
});

app.view<ViewSubmitAction>("reply_submit", async ({ ack, view, body }) => {
  await ack();
  await withState(async (s) => {
    const e = s.requests[view.private_metadata];
    if (!e) return;
    const v = view.state.values;
    const answers: Answer[] = e.req.questions.map((q, i) => {
      const choice = v[`q${i}`]?.choice?.selected_option?.value ?? undefined;
      const note = (q.options?.length ? v[`q${i}_note`]?.note?.value : v[`q${i}`]?.note?.value) ?? undefined;
      return { short: q.short, question: q.question, ...(choice ? { choice } : {}), ...(note ? { note } : {}) };
    });
    const other = v.other?.note?.value ?? undefined;
    e.answers = answers;
    e.other = other ?? undefined;
    e.status = "answered";
    e.answered_at = now();

    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    writeFileSync(
      join(REPLIES, `${e.req.work_item_id}-${ts}.json`),
      JSON.stringify(
        {
          request_id: e.req.id,
          work_item_id: e.req.work_item_id,
          req_name: e.req.req_name,
          pm_name: e.req.pm_name,
          answered_by: body.user.id,
          answered_at: new Date().toISOString(),
          doc_url: e.req.doc_url,
          ...(e.origin === "followup" ? { followup_of: e.parent_id } : {}),
          answers,
          other,
        },
        null,
        2,
      ),
    );

    const designer = await getDesigner();
    await update(e.pm_msg, e.req.title, pmBlocks(e, designer));
    await refreshDesignerView(s, e);
    if (e.answer_msg) await update(e.answer_msg, `${e.req.pm_name} 答复了 ${e.req.req_name}`, answerBlocks(e, false));
    e.answer_msg = await post(await getDm(), `${e.req.pm_name} 答复了 ${e.req.req_name}`, answerBlocks(e));
  });
});

// ---- 产品答复后：再问一句（设计写好问题、点发送才发）----
app.action<BlockAction<ButtonAction>>("followup", async ({ ack, action, body }) => {
  await ack();
  const e = loadState().requests[action.value ?? ""];
  if (e) await client.views.open({ trigger_id: body.trigger_id, view: followupModal(e.req) });
});
app.view<ViewSubmitAction>("followup_submit", async ({ ack, view }) => {
  await ack();
  const q = view.state.values.q?.v?.value?.trim() ?? "";
  const opts = (view.state.values.o?.v?.value ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
  if (!q) return;
  await withState(async (s) => {
    const parent = s.requests[view.private_metadata];
    if (!parent) return;
    const n = Object.values(s.requests).filter((r) => r.parent_id === parent.req.id).length + 1;
    const req: Request = {
      ...parent.req,
      id: `${parent.req.id}-f${n}`,
      title: `${parent.req.req_name}：设计还想再确认一点`,
      questions: [{ short: trunc(q.replace(/\s+/g, ""), 12), question: q, ...(opts.length ? { options: opts } : {}) }],
    };
    const e: ReqEntry = { req, status: "awaiting_designer", origin: "followup", parent_id: parent.req.id, pm_user: parent.pm_user };
    s.requests[req.id] = e;
    await sendToPm(s, e);
  });
});

// ---- 运行异常：重试 ----
app.action<BlockAction<ButtonAction>>("retry", async ({ ack, action }) => {
  await ack();
  await withState(async (s) => {
    const err = s.errors![action.value ?? ""];
    if (!err || err.done) return;
    const [kind, arg] = err.retry.split("|");
    let note = "";
    if (kind === "outbox") {
      const f = join(OUTBOX_DONE, `${arg}.error`);
      if (existsSync(f)) renameSync(f, join(OUTBOX, arg));
      note = "已放回队列，30 秒内重新处理";
    } else if (kind === "sendpm") {
      const e = s.requests[arg];
      if (e?.status === "awaiting_designer") await sendToPm(s, e);
      note = e?.status === "sent_to_pm" ? `已发给 ${e.req.pm_name}` : "还是没发出去，见新的报错";
    } else if (kind === "task") {
      const ids = arg ? arg.split(",").filter(Boolean) : [];
      for (const id of ids) patchShadow(s, id, { force_review: true });
      note = ids.length
        ? `已把 ${ids.length} 条需求标记为重新预审，下次定时运行（30 分钟内）会重跑`
        : "下次定时运行（30 分钟内）会自动重试；急的话在 Claude 应用「已计划」里点「立即运行」";
    }
    err.done = true;
    await update(err.msg, err.text, errorBlocks(err.text, err.id, true));
    await reply(err.msg, note);
  });
});

await app.start();
watchJobs();
startBoard({
  permalink,
  draftPlan: async (wid) => {
    const s = loadState();
    const plan = defaultPlan(s, wid);
    if (!plan) return { legacy: true, pages: [], blocked: [], skip: [], noDev: [] };
    return {
      legacy: false,
      onlyUnlocked: plan.onlyUnlocked,
      pages: plan.pick.map((x) => ({ name: x.p.name, how: `${x.p.cell} · ${normMethod(x.p.method)}`, variants: plan.compare.has(x.i) ? 3 : 1 })),
      blocked: plan.blocked,
      skip: plan.skip,
      noDev: plan.noDev,
    };
  },
  resendPreview,
  nudgePreview: async (wid) => {
    const t = await nudgeTarget(loadState(), wid);
    return { to: t.pmName, text: t.text };
  },
  run: async (act, arg, text) => {
    const need = (msg: string) => {
      if (!text?.trim()) throw new Error(msg);
      return text.trim().slice(0, 3000);
    };
    switch (act) {
      case "approve":
        return approve(arg, "待过稿");
      case "approve_done":
        return approve(arg, "已完成");
      case "redo":
        return redoDraft(arg, need("写一句意见再重出"));
      case "retry":
        return retryDraft(arg);
      case "cancel":
        return cancelDraft(arg);
      case "nudge":
        return nudge(arg, need("消息不能为空"));
      case "resend":
        return resendToPm(arg, need("至少留一个问题"));
      case "postpone": {
        let input: PostponeInput;
        try {
          input = JSON.parse(text ?? "{}");
        } catch {
          throw new Error("内容不对");
        }
        return postponeFromBoard(arg, input);
      }
      case "unpostpone":
        return unpostpone(arg);
      case "link": {
        let input: LinkInput;
        try {
          input = JSON.parse(text ?? "{}");
        } catch {
          throw new Error("内容不对");
        }
        return linkFromBoard(arg, input);
      }
      case "share":
        return queueShare(arg, text?.trim() || undefined);
      case "link_done":
        return linkDone(arg, text);
      case "draft":
        return oneClickDraft(arg, text?.trim() ? text.trim().slice(0, 2000) : undefined);
      case "force":
      case "nodesign":
      case "undesign":
      case "mute":
      case "unmute":
        return reviewCommand(act, arg);
    }
    throw new Error("不认识这个操作");
  },
});
console.log(`[prd-review-bot] started ${now()}, watching ${OUTBOX}`);
await poll().catch((err) => console.error("[poll]", err));
setInterval(() => poll().catch((err) => console.error("[poll]", err)), POLL_MS);
