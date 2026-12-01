// 设计预审机器人（Slack 或飞书，见 chat/；都用长连接，不需要公网地址）。
// 预审结果 → 私信设计（开始出稿 / 发给产品 / 预审详情 / ⋯）→ 产品逐条答复 → 按答复出稿 / 再问一句
// 出稿任务写进 draft-jobs/，由 Claude 应用的定时任务 ai-draft-runner 领取执行，结果写回 draft-results/。
import { chat, list, str, type Block, type Submission } from "./chat";
import { BOARD_ONLY } from "./chat/name";
import { AS_ME, readReplyAsMe } from "./asme";
import { answerTemplateText, parseAnswers } from "./answers";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  BASE, DESIGN_REPO, DRAFT_ROOT, JOBS, JOBS_DONE, JOBS_RUNNING, OUTBOX, OUTBOX_DONE, REPLIES, RESULTS, RESULTS_DONE,
  flushPatches, isTest, meegleUrl, TRACKER, loadState, logEvent, now, patchShadow, readShadow, saveState, stamp, trunc, writeJsonAtomic,
} from "./store";
import { myTodoCards, reviewNudge, startBoard, suggestAll, suggestFor, type ReviewNudge, type SuggestItem } from "./board";
import { ledgerUpdate } from "./ledger";
import { ANSWER_WORKDAYS, DESIGNER_SLOTS, PM_SLOTS, addWorkdays, bjDate, dueSlot, logNotify, markSlot, md as mdDate, nextSlot, tierFor, urgent } from "./notify";
import { MEEGLE_OPS, MEEGLE_RESULTS, MEEGLE_RESULTS_DONE, kickMeegle } from "./meegle";
import { registerTog } from "./agent-chat";
import { addCorrection, recordP0Edits } from "./corrections";
import { recordDecision, recordPagePick, recordSendPm } from "./decisions";
import { checkDraft } from "./draft-check";
import { checkReview, reportFile } from "./review-check";
import { kickReview, kickRunner, watchJobs } from "./runner";
import { kickSync, type SyncResult } from "./sync";
import { applyDsResult, applyDsSync, backflowFeedback, dsDoneNotice, dsSyncItems, dropDsItem, ingestDsBacklog, planDsItem, registerDs } from "./ds-backlog";
import type { Answer, DigestItem, DraftEntry, MeegleOp, MeegleOpResult, Question, DraftJob, DraftResult, MsgRef, ReqEntry, Request, Review, ReviewEntry, State } from "./types";
import {
  answerBlocks, draftModal, draftResultBlocks, draftStatusBlocks, errorBlocks, followupModal, isDeep, legacyDesignerBlocks,
  NA_ANSWER, normMethod, pageState, pmBlocks, previewModal, redoModal, replyModal, reviewBlocks, sendPmModal, tweakModal, UX_PRINCIPLES,
} from "./ui";

const DESIGNER_EMAIL = process.env.DESIGNER_EMAIL ?? "";
if (!DESIGNER_EMAIL) throw new Error("缺少 DESIGNER_EMAIL：设计师在聊天工具里的邮箱，见 config.example.env");
const POLL_MS = 30_000;
/** Meegle 里「UI & UX」角色的 role_key（转交时把这个角色换成接手人），在 Meegle 空间设置里查 */
const MEEGLE_DESIGNER_ROLE = process.env.MEEGLE_DESIGNER_ROLE ?? "";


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
  designerId = (await chat.userByEmail(DESIGNER_EMAIL))?.id;
  if (!designerId) throw new Error(`找不到设计师账号：${DESIGNER_EMAIL}`);
  return designerId;
}
let dmChannel: string | undefined;
async function getDm(): Promise<string> {
  if (dmChannel) return dmChannel;
  dmChannel = await chat.dm(await getDesigner());
  return dmChannel;
}

async function post(to: string, text: string, blocks: Block[], thread?: MsgRef): Promise<MsgRef> {
  return chat.post(to, { text, blocks }, thread);
}

// ---- 给你的消息：按注意力分档（notify.ts）----
/** 一件事要告诉你：急的马上发，不急的进 10:00 / 16:00 汇总，过程通知不发 */
async function toDesigner(s: State, item: Omit<DigestItem, "at">, tier = tierFor(s, item.kind, item.wid)) {
  if (tier === "quiet") return;
  if (tier === "now") {
    await renderItem(s, { ...item, at: new Date().toISOString() }, await getDm());
    logNotify({ to: "designer", role: "designer", tier: "now", kind: item.kind, wid: item.wid });
    return;
  }
  const q = (s.digest_queue ??= []);
  // 同一件事（同一条需求的新预审、同一份稿子）只留最新一条
  const i = q.findIndex((x) => x.kind === item.kind && x.key === item.key);
  if (i >= 0) q.splice(i, 1);
  q.push({ ...item, at: new Date().toISOString() });
}
/** 画一件事的卡片：review / draft_result / answer / error 按最新状态重画，并把消息位置记回去，之后照常更新 */
async function renderItem(s: State, it: DigestItem, ch: string, thread?: MsgRef) {
  switch (it.kind) {
    case "review": {
      const e = s.reviews![it.key];
      if (!e || e.muted) return;
      e.msg = await post(ch, e.review.title, reviewBlocks(e, reqOf(s, e), latestDraft(s, it.key)), thread);
      return;
    }
    case "draft_result": {
      const d = s.drafts![it.key];
      if (!d?.result || d.status === "redone" || d.status === "cancelled") return;
      d.result_msg = await post(ch, `${d.result.status === "ok" ? "出稿完成" : "出稿失败"} · ${d.job.req_name}`, draftResultBlocks(d), thread);
      await uploadShots(d);
      return;
    }
    case "answer": {
      const e = s.requests[it.key];
      if (!e) return;
      e.answer_msg = await post(ch, `${e.req.pm_name} 答复了 ${e.req.req_name}`, answerBlocks(e), thread);
      return;
    }
    case "error": {
      const er = s.errors![it.key];
      if (!er || er.done) return;
      er.msg = await post(ch, `⚠️ ${er.text}`, errorBlocks(er.text, er.id, false), thread);
      return;
    }
    default:
      if (it.blocks) await post(ch, it.text ?? it.line, it.blocks, thread);
  }
}
/** 出稿截图传到结果消息的回复里（不单独占一条私信）；传不上去时告诉你截图在本机哪个文件夹 */
async function uploadShots(d: DraftEntry) {
  const shots = (d.result?.screenshots ?? []).map((p) => reportFile(p, BASE)).filter((p): p is string => !!p).slice(0, 4);
  if (!shots.length || !d.result_msg) return;
  await chat
    .uploadImages(d.result_msg.channel, shots, `${d.job.req_name} · 出稿截图`, d.result_msg)
    .then(() => (d.shots_uploaded = true))
    .catch(async (err) => {
      console.error("[upload]", err?.data ?? err);
      await reply(d.result_msg, `截图没能传到${chat.name}（检查机器人的上传图片权限），在本机这个文件夹：\n\`${dirname(shots[0])}\``);
    });
}
/** 到点发汇总：一条消息列出新到的事和轮到你的事，每件事的卡片和按钮挂在回复里 */
async function flushDesignerDigest(s: State) {
  const slot = dueSlot(s, "designer", DESIGNER_SLOTS);
  if (!slot) return;
  const items = s.digest_queue ?? [];
  const todo = myTodo(s).filter((t) => !items.some((it) => it.wid === t.id));
  markSlot(s, "designer", slot);
  if (!items.length && !(slot.endsWith(DESIGNER_SLOTS[0]) && todo.length)) return;
  const morning = slot.endsWith(DESIGNER_SLOTS[0]);
  const lines = [
    ...items.map((it) => `• ${it.line}`),
    ...(todo.length ? [`${items.length ? "\n" : ""}*还在等你的*`, ...todo.slice(0, 8).map((t) => `• ${t.name}：${t.next}`)] : []),
    ...(todo.length > 8 ? [`…还有 ${todo.length - 8} 件，看板「需求工作台」里看`] : []),
  ];
  const head = `*${morning ? "上午" : "下午"}汇总* · 新到 ${items.length} 件${todo.length ? ` · 还在等你 ${todo.length} 件` : ""}`;
  const parent = await post(await getDm(), `${morning ? "上午" : "下午"}汇总：新到 ${items.length} 件`, [
    { t: "md", text: `${head}\n${lines.join("\n")}` },
    { t: "ctx", texts: [`每件事的详情和按钮在下面的回复里 · 急的事不等汇总，马上私信你 · <http://localhost:4317|看板>`] },
  ]);
  for (const it of items) await renderItem(s, it, parent.channel, parent).catch((err) => console.error("[digest]", it.kind, it.key, err?.data ?? err));
  s.digest_queue = [];
  logNotify({ to: "designer", role: "designer", tier: "digest", kind: "digest", n: items.length });
}
async function update(ref: MsgRef | undefined, text: string, blocks: Block[]) {
  if (ref) await chat.update(ref, { text, blocks });
}
async function reply(ref: MsgRef | undefined, text: string) {
  if (ref) await chat.reply(ref, text);
}

const myTodo = (_s: State) => myTodoCards();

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
  s.errors![id] = { id, text, retry };
  await toDesigner(s, { kind: "error", key: id, line: `⚠️ 出错了：${trunc(text.split("\n")[0], 60)}` });
}

// ---- 发给产品（只在设计点了「发给产品」之后调用）----
async function sendToPm(s: State, e: ReqEntry) {
  const designer = await getDesigner();
  try {
    let pmId = e.pm_user;
    if (!pmId) {
      pmId = (await chat.userByEmail(e.req.pm_email))?.id;
    }
    if (!pmId) throw new Error(`找不到 ${e.req.pm_email}`);
    e.pm_user = pmId;
    e.status = "sent_to_pm";
    // 不急的排进这位产品的汇总（10:30 / 16:30 一条）；急的需求、你的追问、测试马上发
    const wid = e.req.work_item_id;
    // 只用看板时你已经自己发出去了，马上记为已发，不排汇总
    if (BOARD_ONLY || process.env.NOTIFY_MODE === "now" || isTest(wid) || isTest(e.req.id) || e.origin === "followup" || urgent(s, wid)) {
      await deliverToPm(e, pmId, designer);
      logNotify({ to: e.req.pm_name, role: "pm", tier: "now", kind: "pm_request", wid });
    } else {
      e.queued_at = now();
      const q = ((s.pm_queue ??= {})[pmId] ??= []);
      if (!q.includes(e.req.id)) q.push(e.req.id);
    }
    await refreshDesignerView(s, e);
    if (e.origin === "followup")
      await reply(s.requests[e.parent_id ?? ""]?.answer_msg, `已把补充问题发给 ${e.req.pm_name}：${e.req.questions[0]?.question ?? ""}`);
  } catch (err) {
    e.status = "awaiting_designer";
    await postError(s, `发给 ${e.req.pm_name} 失败：${String(err)}`, `sendpm|${e.req.id}`);
  }
}

/** 真正把一组问题发到产品那里（单独一条，或挂在汇总消息的回复里）；从这一刻算 3 个工作日的答复期 */
async function deliverToPm(e: ReqEntry, ch: string, designer: string, thread?: MsgRef) {
  e.sent_at = now();
  e.due = addWorkdays(ANSWER_WORKDAYS);
  e.pm_msg = await post(ch, e.req.title, pmBlocks(e, designer), thread);
}
/** 到点发产品汇总：每位产品一条，列出要定的需求，每个需求的问题和「逐条回复」挂在回复里 */
async function flushPmDigest(s: State) {
  const slot = dueSlot(s, "pm", PM_SLOTS);
  if (!slot) return;
  markSlot(s, "pm", slot);
  const designer = await getDesigner();
  for (const [pmId, ids] of Object.entries(s.pm_queue ?? {})) {
    const reqs = ids.map((id) => s.requests[id]).filter((e): e is ReqEntry => !!e && e.status === "sent_to_pm" && !e.pm_msg);
    if (!reqs.length) {
      delete s.pm_queue![pmId];
      continue;
    }
    const n = reqs.reduce((x, e) => x + e.req.questions.length, 0);
    const due = addWorkdays(ANSWER_WORKDAYS);
    try {
      const parent = await post(pmId, `设计预审：${reqs.length} 个需求共 ${n} 个问题等你定`, [
        { t: "md", text: `*设计预审 · ${reqs.length} 个需求共 ${n} 个问题等你定*\n${reqs.map((e) => `• ${e.req.req_name}：${e.req.questions.length} 个问题`).join("\n")}` },
        { t: "ctx", texts: [`每个需求的问题和「逐条回复」在下面的回复里，每条都附了建议答案，同意就直接提交。*${mdDate(due)}* 前没回的，按建议答案处理，之后想改随时能改。有疑问找 <@${designer}>。`] },
      ]);
      for (const e of reqs) {
        await deliverToPm(e, parent.channel, designer, parent);
        await refreshDesignerView(s, e);
      }
      logNotify({ to: reqs[0].req.pm_name, role: "pm", tier: "digest", kind: "pm_request", n: reqs.length });
      delete s.pm_queue![pmId];
    } catch (err) {
      console.error("[pm-digest]", err);
      await postError(s, `给 ${reqs[0].req.pm_name} 的汇总没发出去：${String(err)}`, `sendpm|${reqs[0].req.id}`);
    }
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
  // 「已排队」是过程通知：预审消息和看板上都会显示，不再单独私信（测试数据照发，方便看）
  if (tierFor(s, "draft_status", d.job.work_item_id) !== "quiet" || isTest(d.job.work_item_id))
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

/**
 * 设计系统发了新版（出稿助手检查到后写 outbox/ds_update-*.json）：给还在进行中的稿子各排一个「换设计系统」任务。
 * 复用重出流程；不改台账阶段、不自动发布 分享平台（设计师确认后点「重新导出分享页」）。
 * 跳过：已完成、不需要设计、测试需求、正在出稿的（等它出完，下次设计系统检查会再排）。
 */
async function ingestDsUpdate(s: State, u: { ds_url: string; ds_title?: string; version: string }) {
  const title = u.ds_title ?? "设计系统";
  const queued: string[] = [];
  const skipped: string[] = [];
  for (const [wid, e] of Object.entries(s.reviews!)) {
    if (isTest(wid) || e.no_design) continue;
    const ids = (e.drafts ?? []).filter((id) => s.drafts![id]?.status !== "cancelled");
    const last = ids.length ? s.drafts![ids[ids.length - 1]] : undefined;
    const canvas = last && (last.result?.canvas_url ?? last.job.canvas_url);
    if (!last || !canvas) continue;
    if (last.stage === "已完成") continue;
    if (last.status === "queued" || last.status === "running") {
      skipped.push(`${last.job.req_name}（正在出稿）`);
      continue;
    }
    if (last.job.ds_upgrade?.version === u.version) continue;
    const d = queueJob(
      s,
      redoJob(last.job, {
        canvas_url: canvas,
        ds_upgrade: { ds_url: u.ds_url, ds_title: title, version: u.version },
        no_publish: true,
        feedback: undefined,
        qc_fix: undefined,
        mode: undefined,
        note: `设计系统「${title}」发了新版：只把画布里的设计系统换成新版，修好因此坏掉的屏，不改设计`,
        attempt: 1,
      }),
    );
    d.stage = last.stage;
    queued.push(d.job.req_name);
    await refreshReview(s, wid);
  }
  logEvent({ type: "ds_update", ds_url: u.ds_url, version: u.version, queued, skipped });
  if (!queued.length && !skipped.length) return;
  await post(
    await getDm(),
    `设计系统「${title}」发了新版`,
    [
      {
        t: "md",
        text:
          `*🎨 设计系统「${title}」发了新版*\n` +
          (queued.length ? `已排队把 ${queued.length} 份稿子换成新版：${queued.join("、")}。换完逐份发「出稿完成」，附新截图。\n` : "") +
          (skipped.length ? `暂时跳过：${skipped.join("、")}，出完后下次检查再换。\n` : "") +
          `说明页和 demo 不会自动更新，你看过没问题再在看板上点「画布改完了，重新导出分享页」。`,
      },
    ],
  );
}

// 设计系统待优化（ds-backlog.ts）用到的发消息和状态函数
const dsDeps = { post, update, getDm, withState };

// ---- 轮询：预审结果、异常、旧格式请求 ----
async function ingestReview(s: State, rv: Review) {
  const wid = rv.work_item_id;
  // 质检：不合格的先退回重审一次（带上原因），不私信；重审后还不合格就照常私信，但把问题写在消息里
  const problems = checkReview(rv, BASE);
  const retried = s.review_checks?.[wid];
  if (problems.length && !retried && !isTest(wid)) {
    (s.review_checks ??= {})[wid] = { review_id: rv.id, problems, at: new Date().toISOString() };
    patchShadow(s, wid, { force_review: true, review_feedback: problems });
    logEvent({ type: "review_check_failed", work_item_id: wid, review_id: rv.id, problems });
    console.log(`[check] ${wid} 质检没过，退回重审：${problems.join("；")}`);
    return;
  }
  if (retried) {
    delete s.review_checks![wid];
    patchShadow(s, wid, { review_feedback: null });
  }
  const old = s.reviews![wid];
  const e: ReviewEntry = {
    review: rv,
    muted: old?.muted,
    no_design: old?.no_design,
    drafts: old?.drafts ?? [],
    old_msgs: [...(old?.old_msgs ?? []), ...(old?.msg ? [old.msg] : [])],
    pm_req_id: old?.pm_req_id,
    check_problems: problems.length ? problems : undefined,
  };
  if (rv.pm_request) {
    const prev = reqOf(s, old);
    if (prev?.status === "awaiting_designer") prev.status = "superseded";
    s.requests[rv.pm_request.id] = { req: rv.pm_request, status: "awaiting_designer", origin: "review" };
    e.pm_req_id = rv.pm_request.id;
  }
  s.reviews![wid] = e;
  if (old?.msg) await update(old.msg, old.review.title, reviewBlocks(old, reqOf(s, old), latestDraft(s, wid), true));
  if (!e.muted) await toDesigner(s, { kind: "review", key: wid, wid, line: `📋 预审完成：${rv.title}` });
  await autoDraftOnReview(s, wid);
}

async function pollOutbox(s: State) {
  const files = readdirSync(OUTBOX).filter((f) => f.endsWith(".json")).sort();
  for (const f of files) {
    const path = join(OUTBOX, f);
    try {
      const data = JSON.parse(readFileSync(path, "utf8"));
      if (data.kind === "review") await ingestReview(s, data as Review);
      else if (data.kind === "ds_backlog") await ingestDsBacklog(s, data, dsDeps);
      else if (data.kind === "ds_update") await ingestDsUpdate(s, data as { ds_url: string; ds_title?: string; version: string });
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
  return withState((s) => queueShareIn(s, draftId, note));
}
/** 同上，用于已经在 withState 里的地方（quiet：不在 Slack 回帖，由调用方自己说） */
async function queueShareIn(s: State, draftId: string, note?: string, quiet = false): Promise<string> {
  {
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
    if (quiet) return "已排队重新导出";
    if (canvas) {
      await reply(d.result_msg ?? d.status_msg, "已让出稿助手按画布现在的样子重新导出分享页和 demo，链接不变，好了会回在这里。");
      return "已排队，出稿助手按画布现在的样子重新导出，链接不变";
    }
    await reply(d.result_msg ?? d.status_msg, "已让出稿助手补一份分享页，10 分钟内开始，好了会回在这里。");
    return "已排队，出稿助手 10 分钟内开始截图、做分享页，好了卡片上会出现「打开预览」";
  }
}
/** 补分享页任务的结果：把地址写回原来那次出稿，更新聊天消息 */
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
    // 质检：缺页、缺截图、链接打不开的先退回补一次，不私信；补完还不齐就照常私信，把问题写在消息里
    const problems = await checkDraft(d.job, r);
    if (problems.length && !d.job.qc_fix && !isTest(d.job.work_item_id)) {
      d.status = "redone";
      d.qc_problems = problems;
      const canvas = r.canvas_url ?? d.job.canvas_url;
      const nd = queueJob(
        s,
        redoJob(d.job, {
          qc_fix: problems,
          attempt: 1,
          branch: r.branch ?? d.job.branch,
          worktree: r.worktree ?? d.job.worktree,
          ...(canvas ? { canvas_url: canvas } : {}),
        }),
      );
      nd.status_msg = d.status_msg;
      await update(nd.status_msg, `质检没过，AI 正在补 · ${d.job.req_name}`, draftStatusBlocks(nd));
      logEvent({ type: "draft_check_failed", work_item_id: d.job.work_item_id, job_id: d.job.id, problems });
      console.log(`[check] 出稿 ${d.job.id} 质检没过，退回补出：${problems.join("；")}`);
      continue;
    }
    if (problems.length) d.qc_problems = problems;
    // 换完设计系统、没有坏屏：之前导出过分享页的，自动按新画布重新导出（链接不变）
    let reshared = false;
    if (r.status === "ok" && d.job.ds_upgrade && !problems.length && r.self_review?.verdict !== "redo") {
      const hadShare = Object.values(s.drafts!).some(
        (x) => x.job.work_item_id === d.job.work_item_id && x.job.id !== d.job.id && (x.result?.share_url || x.result?.preview?.url),
      );
      if (hadShare)
        reshared = await queueShareIn(s, d.job.id, "设计系统换新版后自动重新导出：稿子没改，只按画布现在的样子更新说明页和 demo", true)
          .then(() => true)
          .catch((err) => (console.error("[ds-reshare]", err), false));
    }
    await toDesigner(s, {
      kind: "draft_result",
      key: d.job.id,
      wid: d.job.work_item_id,
      line:
        r.status !== "ok"
          ? `⚠️ 出稿失败：${d.job.req_name}`
          : d.job.ds_upgrade
            ? reshared
              ? `🎨 已换成新版设计系统：${d.job.req_name}（说明页和 demo 正在自动重新导出，链接不变）`
              : `🎨 已换成新版设计系统：${d.job.req_name}（说明页和 demo 还是旧版，确认后点「重新导出分享页」）`
            : `✅ 出稿完成，待快审：${d.job.req_name}（${d.job.pages.length} 页）`,
    }, r.status === "ok" ? undefined : "digest");
    await update(d.status_msg, d.job.req_name, draftStatusBlocks(d));
    await refreshReview(s, d.job.work_item_id);
    // 换设计系统不改台账阶段（比如「待过稿」的稿子换完还是待过稿）
    if (r.status === "ok" && !d.job.ds_upgrade)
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
  return `已关联，${chat.name}里会收到「出稿完成」消息，快审通过、重出照常用`;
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
    const mid = meegleIdOf(wid);
    const wantMeegle = TRACKER === "meegle" && !!mid && (input.meegleComment || input.meegleSchedule);
    const opId = `${wid}-${stamp()}`;
    if (wantMeegle) {
      const op: MeegleOp = {
        id: opId,
        work_item_id: mid!,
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
      ? `已往后排，台账改为暂停；Meegle 评论和排期正在写，好了${chat.name}里告诉你`
      : `已往后排，台账改为暂停${TRACKER !== "meegle" ? "" : /^\d+$/.test(wid) ? "（这次没写 Meegle）" : "（测试数据不写 Meegle）"}`;
  });
  kickMeegle();
  return msg;
}
/** 建议排期：把建议的设计期填进 Meegle「UI/UX 设计」排期（只填排期，不发评论） */
// ---- 请假：记在看板上，排期算工作日时跳过；不写 Meegle、不发消息 ----
function leaveDays(s: State): Set<string> {
  const out = new Set<string>();
  for (const l of s.leaves ?? [])
    for (let d = l.start; d <= l.end; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) out.add(d);
  return out;
}
async function leaveAdd(input: { start?: string; end?: string; note?: string }): Promise<string> {
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  if (!ymd.test(input.start ?? "") || !ymd.test(input.end ?? "") || input.end! < input.start!) throw new Error("开始、结束日期不对");
  return withState(async (s) => {
    (s.leaves ??= []).push({ id: `l${Date.now()}`, start: input.start!, end: input.end!, ...(input.note?.trim() ? { note: input.note.trim().slice(0, 40) } : {}), at: new Date().toISOString() });
    s.leaves.sort((a, b) => a.start.localeCompare(b.start));
    const md = (x: string) => `${Number(x.slice(5, 7))}.${x.slice(8, 10)}`;
    return `已登记 ${md(input.start!)}${input.end !== input.start ? `～${md(input.end!)}` : ""} 请假，排期会跳过这几天`;
  });
}
async function leaveDel(id: string): Promise<string> {
  return withState(async (s) => {
    const before = s.leaves?.length ?? 0;
    s.leaves = (s.leaves ?? []).filter((l) => l.id !== id);
    return before === s.leaves.length ? "没找到这条请假" : "已删掉这条请假";
  });
}

/** 需求在 Meegle 上的编号：仅 TRACKER=meegle 时有效；数字编号就是它，手工加的需求看 state.json 里的 meegle_id */
function meegleIdOf(wid: string): string | undefined {
  if (TRACKER !== "meegle") return undefined;
  if (/^\d+$/.test(wid)) return wid;
  const m = (readShadow()?.items[wid] as Record<string, any> | undefined)?.meegle_id;
  return typeof m === "string" && /^\d+$/.test(m) ? m : undefined;
}
/** 卡片上手动设置排期：记在看板上，勾了就同时填进 Meegle「UI/UX 设计」排期 */
type SetSchedInput = { start?: string; end?: string; meegle?: boolean; clear?: boolean };
async function setSchedule(wid: string, input: SetSchedInput): Promise<string> {
  if (input.clear) {
    return withState(async (s) => {
      if (!s.sched_writes?.[wid]) return "这条没有设过排期";
      delete s.sched_writes[wid];
      return "已清掉看板上的排期；Meegle 上已经填的排期不会自动清，需要的话自己改";
    });
  }
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  if (!ymd.test(input.start ?? "") || !ymd.test(input.end ?? "") || input.end! < input.start!) throw new Error("开始、结束日期不对");
  // 工作日天数（跳过周末和请假）
  const off = leaveDays(loadState());
  let days = 0;
  for (let d = input.start!; d <= input.end!; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
    const w = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (w !== 0 && w !== 6 && !off.has(d)) days++;
  }
  days = Math.max(days, 0.5);
  const mid = meegleIdOf(wid);
  const toMeegle = !!input.meegle && !!mid;
  const name = await withState(async (s) => {
    const it = (readShadow()?.items[wid] ?? {}) as Record<string, any>;
    const name = String(it.name ?? s.reviews![wid]?.review.req_name ?? wid);
    let opId: string | undefined;
    if (toMeegle) {
      opId = `${wid}-sched-${stamp()}`;
      const op: MeegleOp = {
        id: opId,
        work_item_id: mid!,
        req_name: name,
        schedule: { node: "state_1", start: input.start!, end: input.end!, points: days, owner_email: DESIGNER_EMAIL },
        created_at: new Date().toISOString(),
      };
      writeJsonAtomic(join(MEEGLE_OPS, `${opId}.json`), op);
    }
    (s.sched_writes ??= {})[wid] = {
      start: input.start!, end: input.end!, days, at: new Date().toISOString(), manual: true,
      ...(opId ? { op_id: opId } : {}), meegle: toMeegle ? "queued" : "local",
    };
    return name;
  });
  if (toMeegle) kickMeegle();
  const md = (x: string) => `${Number(x.slice(5, 7))}.${x.slice(8, 10)}`;
  return `「${trunc(name, 16)}」排期 ${md(input.start!)}～${md(input.end!)}（${days} 个工作日）已保存${toMeegle ? `，正在填进 Meegle，好了${chat.name}里告诉你` : mid ? "，没写 Meegle" : ""}`;
}

async function scheduleToMeegle(items: SuggestItem[]): Promise<string> {
  const ok = items.filter((x) => !!meegleIdOf(x.id) && x.action === "meegle");
  if (!ok.length) throw new Error("没有可以填的：只填真实需求、赶得上截止的");
  await withState(async (s) => {
    for (const x of ok) {
      const opId = `${x.id}-sched-${stamp()}`;
      const op: MeegleOp = {
        id: opId,
        work_item_id: meegleIdOf(x.id)!,
        req_name: x.name,
        schedule: { node: "state_1", start: x.start, end: x.end, points: x.days, owner_email: DESIGNER_EMAIL },
        created_at: new Date().toISOString(),
      };
      writeJsonAtomic(join(MEEGLE_OPS, `${opId}.json`), op);
      (s.sched_writes ??= {})[x.id] = { start: x.start, end: x.end, days: x.days, at: new Date().toISOString(), op_id: opId, meegle: "queued" };
    }
  });
  kickMeegle();
  return ok.length === 1 ? `正在把设计期填进 Meegle，好了${chat.name}里告诉你` : `正在把 ${ok.length} 条的设计期填进 Meegle，好了${chat.name}里告诉你`;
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
    if (await applyDsResult(s, r, dsDeps).catch((err) => (console.error("[ds] 回写结果处理失败", err), true))) continue;
    const sw = Object.entries(s.sched_writes ?? {}).find(([, w]) => w.op_id === r.id);
    if (sw) {
      sw[1].meegle = r.status === "ok" ? "done" : "failed";
      if (r.status !== "ok") sw[1].meegle_error = r.error ?? String(r.schedule ?? "");
    }
    const ho = Object.entries(s.handoffs ?? {}).find(([, h]) => h.op_id === r.id);
    const pd = Object.values(s.drafts ?? {}).find((d) => d.pass_op_id === r.id);
    if (ho) {
      ho[1].meegle = r.status === "ok" ? "done" : "failed";
      if (r.status !== "ok") ho[1].meegle_error = r.error ?? String(r.handoff ?? r.comment ?? "");
    }
    const entry = Object.entries(s.postpones ?? {}).find(([, p]) => p.op_id === r.id);
    const wid = entry?.[0] ?? sw?.[0] ?? ho?.[0] ?? pd?.job.work_item_id ?? r.id.replace(/-(sched-|handoff-|pass-)?\d{14}$/, "");
    if (entry) {
      entry[1].meegle = r.status === "ok" ? "done" : "failed";
      if (r.status !== "ok") entry[1].meegle_error = r.error ?? [r.comment, r.schedule].filter((x) => x && x !== "ok").join("；");
    }
    const url = meegleUrl(wid) ?? "";
    const parts = [
      r.handoff && `UI & UX ${r.handoff === "ok" ? "已换成接手人" : `没换成（${r.handoff}）`}`,
      r.finish_node && `「UI/UX 设计」节点${r.finish_node === "ok" ? "已完成" : `没完成（${r.finish_node}）`}`,
      r.comment && `评论${r.comment === "ok" ? "已发" : `没发上（${r.comment}）`}`,
      r.schedule && `设计排期${r.schedule === "ok" ? "已填" : `没填上（${r.schedule}）`}`,
    ].filter(Boolean).join("，");
    // 写好了是过程通知（看板上显示「已写进 Meegle」），不推；没写全才进汇总
    const what = pd ? `过稿通过 · ${pd.job.req_name}` : ho ? `转给 ${ho[1].to_name}` : sw ? `设计排期 · ${sw[1].start.slice(5)}～${sw[1].end.slice(5)}` : "往后排";
    await toDesigner(
      s,
      {
        kind: "meegle",
        key: r.id,
        wid,
        line: `⚠️ Meegle 没写全：${what}`,
        text: `${what} · Meegle ${r.status === "ok" ? "已写好" : "没写全"}`,
        blocks: [{ t: "md", text: `*${what} · ${r.status === "ok" ? "Meegle 已写好" : "⚠️ Meegle 没写全"}*\n${parts || r.error || ""}${url ? `\n<${url}|在 Meegle 里看>` : ""}` }],
      },
      r.status === "ok" ? tierFor(s, "meegle_ok", wid) : undefined,
    ).catch((err) => console.error("[meegle] 私信失败", err));
  }
}

// ---- 转给其他设计师：私信对方交接信息；Meegle 把 UI & UX 换成对方（确认后才做） ----
type HandoffInput = { email?: string; text?: string; meegle?: boolean; comment?: boolean };
async function handoffFromBoard(wid: string, input: HandoffInput): Promise<string> {
  const email = (input.email ?? "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("填一下接手设计师的邮箱");
  if (email === DESIGNER_EMAIL.toLowerCase()) throw new Error("这是你自己的邮箱");
  const u = await chat.userByEmail(email).catch(() => undefined);
  const userId = u?.id;
  if (!userId) throw new Error(`${chat.name}上找不到 ${email}`);
  const toName = (u?.name || email.split("@")[0]).replace(/\s*[（(].*$/, "");
  const mid = meegleIdOf(wid);
  const text = (input.text ?? "").trim().slice(0, 3000);
  const res = await withState(async (s) => {
    const it = (readShadow()?.items[wid] ?? {}) as Record<string, any>;
    const name = String(it.name ?? s.reviews![wid]?.review.req_name ?? wid);
    let slack: "sent" | "failed" | "skip" = "skip";
    if (text) {
      slack = await chat
        .sendText(userId, text)
        .then(() => "sent" as const)
        .catch((err) => {
          console.error("[handoff] 私信失败", err?.data ?? err);
          return "failed" as const;
        });
    }
    const wantMeegle = TRACKER === "meegle" && !!mid && ((input.meegle && !!MEEGLE_DESIGNER_ROLE) || input.comment);
    const opId = `${wid}-handoff-${stamp()}`;
    if (wantMeegle) {
      const op: MeegleOp = {
        id: opId,
        work_item_id: mid!,
        req_name: name,
        ...(input.meegle && MEEGLE_DESIGNER_ROLE ? { handoff: { role_key: MEEGLE_DESIGNER_ROLE, node: "state_1", from_email: DESIGNER_EMAIL, to_email: email } } : {}),
        ...(input.comment ? { comment: { content: `【设计交接】这条需求的设计转给 ${toName} 接手，后续设计问题请找 TA。`, mention_email: email } } : {}),
        created_at: new Date().toISOString(),
      };
      writeJsonAtomic(join(MEEGLE_OPS, `${opId}.json`), op);
    }
    (s.handoffs ??= {})[wid] = { to_email: email, to_name: toName, at: new Date().toISOString(), ...(wantMeegle ? { op_id: opId } : {}), meegle: wantMeegle ? "queued" : "skip", slack };
    s.designers = [{ email, name: toName }, ...(s.designers ?? []).filter((d) => d.email !== email)].slice(0, 12);
    const e = s.reviews![wid];
    if (e) e.muted = true;
    patchShadow(s, wid, { handed_off: { to: email, at: new Date().toISOString() } });
    await ledger(s, wid, { 阶段: "暂停", 下一步: `设计转给 ${toName} 接手` }, e?.msg);
    logEvent({ type: "handed_off", work_item_id: wid, req_name: name, to: toName });
    return { slack, wantMeegle, name };
  });
  if (res.wantMeegle) kickMeegle();
  return [
    `「${trunc(res.name, 16)}」已转给 ${toName}`,
    res.slack === "sent" ? "已私信交接信息" : res.slack === "failed" ? "私信没发出去，自己跟 TA 说一声" : "",
    res.wantMeegle ? `Meegle 正在改，好了${chat.name}里告诉你` : mid ? "这次没改 Meegle" : "",
  ].filter(Boolean).join("，");
}
async function unhandoff(wid: string): Promise<string> {
  return withState(async (s) => {
    const h = s.handoffs?.[wid];
    if (!h) return "这条没有转出";
    delete s.handoffs![wid];
    const e = s.reviews![wid];
    if (e) e.muted = false;
    patchShadow(s, wid, { handed_off: null });
    await ledger(s, wid, { 阶段: "可出稿", 下一步: "转回设计师处理" }, e?.msg);
    return `已收回到你的看板${h.meegle === "done" ? "；Meegle 上的 UI & UX 角色没有改回来，需要的话自己改" : ""}`;
  });
}

// ---- 下个迭代排期提醒：工作日 9～21 点私信，同样的原因只发一次 ----
const nudgeSig = (n: ReviewNudge) => JSON.stringify(n.reasons.map((r) => [r.key, r.text, r.names]));
async function maybeNudgeReview() {
  const now = new Date(Date.now() + 8 * 3600_000);
  const h = now.getUTCHours();
  const w = now.getUTCDay();
  if (w === 0 || w === 6 || h < 9 || h >= 21) return;
  const n = reviewNudge();
  if (!n?.reasons.length) return;
  const sig = nudgeSig(n);
  const md = (x: string) => `${Number(x.slice(5, 7))}.${x.slice(8, 10)}`;
  await withState(async (s) => {
    if (s.review_pings?.[n.iteration] === sig) return;
    const lines = n.reasons.map((r) => `• ${r.text}${r.names.length ? `：${r.names.join("、")}` : ""}`).join("\n");
    await toDesigner(s, {
      kind: "sched",
      key: n.iteration,
      line: `▲ ${md(n.iteration)} 迭代该看排期了（建议 ${md(n.reviewBy)} 前排好）`,
      text: `${md(n.iteration)} 迭代该看排期了`,
      blocks: [
        { t: "md", text: `*▲ ${md(n.iteration)} 迭代该看排期了*（${md(n.start)} 开工，建议 ${md(n.reviewBy)} 前排好）\n${lines}\n<http://localhost:4317/#schedule|在本机看板打开迭代排期>，看完在看板顶栏点「看过了」` },
      ],
    });
    (s.review_pings ??= {})[n.iteration] = sig;
  });
}

async function poll() {
  await withState(async (s) => {
    flushPatches(s);
    await pollOutbox(s);
    await pollDrafts(s);
    await pollMeegle(s);
    await pollReviewDone(s);
    // 注意力预算：到点发汇总；产品到期没回的按建议答案处理
    await flushPmDigest(s).catch((err) => console.error("[pm-digest]", err));
    await applyDueDefaults(s).catch((err) => console.error("[due-default]", err));
    await flushDesignerDigest(s).catch((err) => console.error("[digest]", err));
  });
  await maybeNudgeReview().catch((err) => console.error("[review-nudge]", err));
  void checkAsMeReplies();
  kickMeegle();
  kickRunner("定时检查");
}

// ---- 预审结果：开始出稿 ----
chat.onAction("draft_start", async (action) => {
  const s = loadState();
  const e = s.reviews![action.value ?? ""];
  if (!e) return;
  const answered = new Set(answersOf(s, e.review.work_item_id).keys());
  await chat.openForm(action, draftModal(e, answered, { wid: e.review.work_item_id }));
});

// ---- 产品答复后：按答复出稿 ----
chat.onAction("draft_answers", async (action) => {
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
  await chat.openForm(action, draftModal(e, answered, { wid, req: r.req.id }));
});

chat.onSubmit("draft_submit", {
  validate: (sub) => (list(sub.values, "pages").length ? undefined : { pages: "至少勾一页" }),
  run: async (sub) => {
    const meta = JSON.parse(sub.meta) as { wid: string; req?: string };
    const picked = list(sub.values, "pages").map(Number);
    const compare = new Set(list(sub.values, "compare").map(Number));
    const note = str(sub.values, "note");
    await withState(async (s) => {
      const e = s.reviews![meta.wid];
      if (!e) return;
      // 预审判「不介入」、你却勾了要出的页：分流可能判轻了
      for (const i of picked) {
        const p = e.review.pages[i];
        if (p?.cell.includes("不介入"))
          addCorrection(s, { work_item_id: meta.wid, req_name: e.review.req_name, review_id: e.review.id, kind: "page_upgraded", short: p.name, before: p.cell });
      }
      // 影子决策：表单默认勾的（和 draftModal 同一套规则）vs 你实际勾的
      const answered = new Set(answersOf(s, meta.wid).keys());
      const ok = e.review.pages.map((p, i) => ({ p, i })).filter((x) => pageState(x.p, answered) === "ok");
      const unlocked = ok.filter((x) => x.p.blocked_by?.length);
      const suggested = (meta.req && unlocked.length ? unlocked : ok.filter((x) => !x.p.cell.includes("不介入"))).map((x) => x.i);
      recordPagePick(s, { work_item_id: meta.wid, req_name: e.review.req_name }, suggested, picked, e.review.pages.map((p) => p.name));
      await announceJob(s, queueDraft(s, meta.wid, picked, compare, note));
    });
  },
});

// ---- 出稿：聊天里的表单和看板「一键出稿」共用 ----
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
 * 默认勾选，和聊天里的出稿表单一致：能出的页都出，「不介入」页不出（研发可自己出），深度介入页出 2～3 版对比，被没答的 P0 卡住的不出。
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
    if (!plan.pick.length) throw new Error(`现在没有默认要出的页面，去${chat.name}里自己勾选`);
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

// ---- 下面这些操作 聊天按钮和本机看板共用，返回一句给人看的结果 ----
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
/** 影子决策：出稿助手自评的「通过 / 重出」vs 你在快审时点的 */
function noteDraftVerdict(s: State, d: DraftEntry, human: "approve" | "redo") {
  const sr = d.result?.self_review;
  if (!sr) return;
  const label = { approve: "快审通过", redo: "重出" };
  recordDecision(s, {
    kind: "draft_review",
    work_item_id: d.job.work_item_id,
    req_name: d.job.req_name,
    ref: d.job.id,
    agent: label[sr.verdict] ?? sr.verdict,
    human: label[human],
    agree: sr.verdict === human,
    reason: sr.reason,
  });
}
function latestReview(s: State, job: DraftJob): Partial<DraftJob> {
  const rv = s.reviews![job.work_item_id]?.review;
  if (!rv || !rv.report_path || rv.id === job.review_id) return {};
  return { review_id: rv.id, report_path: rv.report_path, links: { ...job.links, ...rv.links } };
}
async function redoDraft(id: string, fb: string): Promise<string> {
  return withState(async (s) => {
    const old = s.drafts![id];
    const inReview = old?.status === "approved" && old.stage !== "已完成";
    if (!old || (old.status !== "done" && !inReview)) return "这份稿子已经处理过了";
    if (old.status === "done") noteDraftVerdict(s, old, "redo");
    old.status = "redone";
    await update(old.result_msg, old.job.req_name, draftResultBlocks(old));
    if (inReview) logEvent({ type: "review_changes", work_item_id: old.job.work_item_id, req_name: old.job.req_name, job_id: id, feedback: fb });
    const canvas = old.result?.canvas_url ?? old.job.canvas_url;
    const job = redoJob(old.job, {
      feedback: fb,
      qc_fix: undefined,
      attempt: 1,
      branch: old.result?.branch ?? old.job.branch,
      worktree: old.result?.worktree ?? old.job.worktree,
      ...(canvas ? { canvas_url: canvas } : {}),
      // 换设计系统的稿子点「重出」是要改设计：去掉「只换系统、不改设计、不发分享页」的标记，否则意见会被忽略
      ...(old.job.ds_upgrade ? { ds_upgrade: undefined, no_publish: undefined, note: undefined } : {}),
      // 出稿后预审又跑过：重出按最新的预审报告出（问题与方案、P1 都可能变了）
      ...latestReview(s, old.job),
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

chat.onAction("draft_cancel", async (action) => {
  await cancelDraft(action.value ?? "");
});

// ---- 出稿完成：快审通过 / 重出 / 打开预览 ----
async function approve(id: string, stage: "待过稿" | "已完成"): Promise<string> {
  return withState(async (s) => {
    const d = s.drafts![id];
    if (!d || d.status !== "done") return "这份稿子已经处理过了";
    noteDraftVerdict(s, d, "approve");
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
// ---- 待过稿 → 已完成：看板「过稿通过」，或 Meegle「UI/UX 设计」节点走完自动转 ----
async function passInner(s: State, id: string, by: "board" | "meegle", finishMeegle = false): Promise<string> {
  const d = s.drafts![id];
  if (!d || d.status !== "approved" || d.stage === "已完成") return "这份稿子已经过完稿了";
  const wid = d.job.work_item_id;
  d.stage = "已完成";
  d.passed_at = now();
  d.passed_by = by;
  await update(d.result_msg, `过稿通过 · ${d.job.req_name}`, draftResultBlocks(d));
  const where = whereText(d);
  await ledger(s, wid, { 阶段: "已完成", 下一步: by === "meegle" ? `Meegle「UI/UX 设计」已完成，过稿结束（${where}）` : `过稿通过，已完成（${where}）` }, d.result_msg);
  logEvent({ type: "review_passed", work_item_id: wid, req_name: d.job.req_name, by, job_id: id });
  patchShadow(s, wid, { await_design_done: null });
  const mid = meegleIdOf(wid);
  if (finishMeegle && mid) {
    const opId = `${wid}-pass-${stamp()}`;
    const op: MeegleOp = { id: opId, work_item_id: mid, req_name: d.job.req_name, finish_node: { node: "state_1" }, created_at: new Date().toISOString() };
    writeJsonAtomic(join(MEEGLE_OPS, `${opId}.json`), op);
    d.pass_op_id = opId;
    setTimeout(() => kickMeegle(), 500);
    return `过稿通过，已标记完成；Meegle 节点开始完成，好了${chat.name}里告诉你`;
  }
  return "过稿通过，已标记完成";
}
async function passReview(id: string, input: { meegle?: boolean }): Promise<string> {
  return withState((s) => passInner(s, id, "board", !!input.meegle));
}
/** 待过稿的需求让定时任务盯 Meegle 节点；节点走完就自动转已完成 */
async function pollReviewDone(s: State) {
  const shadow = readShadow();
  if (!shadow) return;
  for (const [id, d] of Object.entries(s.drafts ?? {})) {
    if (d.status !== "approved" || d.stage === "已完成" || isTest(d.job.work_item_id)) continue;
    const wid = d.job.work_item_id;
    const it = (shadow.items[wid] ?? {}) as Record<string, any>;
    if (it.design_node_done_at) {
      const msg = await passInner(s, id, "meegle");
      patchShadow(s, wid, { design_node_done_at: null });
      await toDesigner(s, {
        kind: "pass",
        key: id,
        wid,
        line: `🎉 已完成：${d.job.req_name}（Meegle「UI/UX 设计」节点走完了）`,
        text: `过稿结束 · ${d.job.req_name}`,
        blocks: [{ t: "md", text: `*${d.job.req_name} · 已完成*\nMeegle 上「UI/UX 设计」节点已经走完，看板和台账自动改成已完成。（${msg}）` }],
      }).catch((err) => console.error("[review-done] 私信失败", err));
    } else if (!it.await_design_done && meegleIdOf(wid)) {
      patchShadow(s, wid, { await_design_done: true });
    }
  }
}
/** 看板顶栏「刷新」：先马上轮询一次（出稿、答复、回写结果）；TRACKER=meegle 时再在后台只读拉一遍 Meegle */
async function refreshAll(): Promise<string> {
  await poll().catch((err) => console.error("[refresh] 轮询失败", err));
  if (TRACKER !== "meegle") return `已刷新本机队列（当前 TRACKER=${TRACKER}，不连 Meegle）`;
  const shadow = readShadow();
  const items = Object.entries(shadow?.items ?? {})
    .map(([wid, v]) => {
      const it = v as Record<string, any>;
      const mid = /^\d+$/.test(wid) ? wid : /^\d+$/.test(String(it.meegle_id ?? "")) ? String(it.meegle_id) : "";
      return { wid, mid, it };
    })
    .filter(({ wid, mid, it }) => mid && !isTest(wid) && !it.handed_off && !it.no_design)
    .map(({ wid, mid, it }) => ({ wid, mid, watch_done: !!it.await_design_done }));
  return kickSync([...items, ...dsSyncItems(loadState())], applySync);
}
async function applySync(r: SyncResult) {
  await withState(async (s) => {
    const shadow = readShadow();
    const at = r.finished_at ?? new Date().toISOString();
    for (const [wid, x] of Object.entries(r.items ?? {})) {
      if (applyDsSync(s, wid, x, at)) continue;
      const it = (shadow?.items[wid] ?? {}) as Record<string, any>;
      const patch: Record<string, unknown> = {};
      if (Array.isArray(x.meegle_nodes)) Object.assign(patch, { meegle_nodes: x.meegle_nodes, meegle_nodes_at: at });
      if ("iteration" in x || "my" in x) {
        const old = (it.schedule ?? { dev_start: null, deadlines: [] }) as Record<string, any>;
        // 开工日和迭代对不上（迭代改过）：开工日 = 迭代发布日前 20 天（上个迭代发布后一天），设计截止日跟着平移同样天数（三周一迭代，星期几不变）
        const moved: Record<string, unknown> = {};
        const day = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
        const start = x.iteration ? day(x.iteration, -20) : undefined;
        if (start && start !== old.dev_start) {
          moved.dev_start = start;
          if (old.dev_start && Array.isArray(old.deadlines)) {
            const delta = Math.round((Date.parse(start) - Date.parse(old.dev_start)) / 86400_000);
            moved.deadlines = old.deadlines.map((d: { date?: string | null }) => (d.date ? { ...d, date: day(d.date, delta) } : d));
          }
        }
        patch.schedule = {
          ...old,
          ...moved,
          ...("iteration" in x ? { iteration: x.iteration ?? null } : {}),
          ...(Array.isArray(x.iterations) ? { iterations: x.iterations } : {}),
          ...("my" in x ? { my: x.my ?? null } : {}),
        };
      }
      if (x.design_done && it.await_design_done) patch.design_node_done_at = at;
      if ("project" in x) patch.meegle_project = x.project?.id ? { id: String(x.project.id), name: String(x.project.name ?? "") } : null;
      if (Object.keys(patch).length) patchShadow(s, wid, patch);
    }
    // 项目概况：这次读到的覆盖，读失败的保留上次的
    if ((r.projects && Object.keys(r.projects).length) || Array.isArray(r.my_projects))
      s.projects = { at, items: { ...(s.projects?.items ?? {}), ...(r.projects ?? {}) }, mine: Array.isArray(r.my_projects) ? r.my_projects.map(String) : s.projects?.mine };
    await dsDoneNotice(s, dsDeps);
    await pollReviewDone(s);
  });
}

/** 「发给产品研发看」：把分享页私信给产品、研发，约过稿 */
async function shareForReview(id: string, input: { emails?: string[]; text?: string }): Promise<string> {
  const text = (input.text ?? "").trim().slice(0, 3000);
  if (!text) throw new Error("消息不能为空");
  const emails = [...new Set((input.emails ?? []).map((e) => e.trim().toLowerCase()).filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)))];
  if (!emails.length) throw new Error("至少选一个人");
  if (emails.length > 10) throw new Error("一次最多发 10 个人");
  const sent: string[] = [];
  const failed: string[] = [];
  for (const email of emails) {
    const u = await chat.userByEmail(email).catch(() => undefined);
    const uid = u?.id;
    const name = (u?.name || email.split("@")[0]).replace(/\s*[（(].*$/, "");
    if (!uid) { failed.push(email); continue; }
    const ok = await chat.sendText(uid, text.replace(/^Hi，/, `Hi ${name}，`)).then(() => true).catch(() => false);
    (ok ? sent : failed).push(ok ? name : email);
  }
  await withState(async (s) => {
    const d = s.drafts![id];
    if (!d) return;
    (d.review_shares ??= []).push({ at: new Date().toISOString(), to: sent });
    if (sent.length) logEvent({ type: "review_shared", work_item_id: d.job.work_item_id, req_name: d.job.req_name, to: sent, job_id: id });
  });
  if (!sent.length) throw new Error(`都没发出去：${failed.join("、")}`);
  return `已私信 ${sent.join("、")}${failed.length ? `；没发出去：${failed.join("、")}` : ""}`;
}

chat.onAction("draft_approve", async (action) => {
  await approve(action.value ?? "", "待过稿");
});
chat.onAction("draft_more", async (action) => {
  const [cmd, id] = action.value.split("|");
  if (cmd === "approve_done") await approve(id, "已完成");
  if (cmd === "tweak") {
    const d = loadState().drafts![id];
    if (d?.result) await chat.openForm(action, tweakModal(d));
  }
  if (cmd === "local") {
    const d = loadState().drafts![id];
    if (d?.result) await chat.openForm(action, previewModal(d));
  }
  if (cmd === "reshare") await queueShare(id).catch((err) => console.error("[reshare]", err));
});
chat.onAction("draft_redo", async (action) => {
  await chat.openForm(action, redoModal(action.value ?? ""));
});
chat.onSubmit("redo_submit", {
  validate: (sub) => (str(sub.values, "fb") || list(sub.values, "ux").length ? undefined : { fb: "写一句哪里不对" }),
  run: async (sub) => {
    let fb = str(sub.values, "fb") ?? "";
    if (list(sub.values, "missed").length) await noteMissed(sub.meta, fb);
    const ux = list(sub.values, "ux").map(Number).filter((n) => UX_PRINCIPLES[n - 1]);
    if (ux.length) {
      const names = ux.map((n) => `${n} ${UX_PRINCIPLES[n - 1]}`);
      const d = loadState().drafts![sub.meta];
      if (d) logEvent({ type: "ux_violation", work_item_id: d.job.work_item_id, req_name: d.job.req_name, job_id: d.job.id, principles: ux, feedback: fb });
      fb = `${fb}\n（违反体验原则：${names.join("；")}，按 ux-principles.md 的「出稿时怎么做」改）`;
    }
    await redoDraft(sub.meta, fb);
  },
});
/** 重出时你勾了「这是 PRD 或预审漏掉的问题」 */
async function noteMissed(draftId: string, fb: string) {
  await withState(async (s) => {
    const d = s.drafts![draftId];
    if (d) addCorrection(s, { work_item_id: d.job.work_item_id, req_name: d.job.req_name, review_id: d.job.review_id, kind: "missed", after: fb });
  });
}
chat.onAction("draft_preview", async (action) => {
  const d = loadState().drafts![action.value ?? ""];
  if (d?.result) await chat.openForm(action, previewModal(d));
});
chat.onAction("draft_retry", async (action) => {
  await retryDraft(action.value ?? "");
});

// ---- 预审结果：发给产品（先预览，可删改）----
chat.onAction(/^(send_pm|approve)$/, async (action) => {
  const e = loadState().requests[action.value ?? ""];
  if (!e || e.status !== "awaiting_designer") return;
  await chat.openForm(action, sendPmModal(e.req));
});
/** 发给产品前预览表单里改过的问题；清空问题文字的条目不问 */
function editedQuestions(sub: Submission): Question[] {
  const e0 = loadState().requests[sub.meta];
  if (!e0) return [];
  return e0.req.questions
    .map((q, i) => {
      const text = str(sub.values, `q${i}`)?.trim();
      const opts = (str(sub.values, `o${i}`) ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
      const suggest = str(sub.values, `s${i}`)?.trim();
      return text ? { short: q.short, question: text, ...(opts.length ? { options: opts } : {}), ...(suggest ? { suggest } : {}) } : null;
    })
    .filter((q): q is NonNullable<typeof q> => q !== null);
}
chat.onSubmit("send_pm_submit", {
  validate: (sub) =>
    editedQuestions(sub).length ? undefined : { q0: "至少留一条问题；一条都不想问就在「⋯」里选「这次不发给产品」" },
  run: async (sub) => {
    const questions = editedQuestions(sub);
    await withState(async (s) => {
      const e = s.requests[sub.meta];
      if (!e || e.status !== "awaiting_designer") return;
      noteP0Edits(s, e, questions);
      e.req.questions = questions;
      e.req.title = e.req.title.replace(/有 \d+ 处/, `有 ${questions.length} 处`);
      await sendToPm(s, e);
    });
  },
});
/** 预审提的 P0，你在发给产品前删了、改写了的，记成纠正（追问、旧格式请求不算） */
function noteP0Edits(s: State, e: ReqEntry, questions: Question[]) {
  if (e.origin !== "review") return;
  e.proposed = e.req.questions.length;
  const wid = e.req.work_item_id;
  recordP0Edits(s, { work_item_id: wid, req_name: e.req.req_name, review_id: s.reviews![wid]?.review.id }, e.req.questions, questions);
  recordSendPm(s, { work_item_id: wid, req_name: e.req.req_name }, e.req.questions, questions);
}
async function decline(id: string) {
  await withState(async (s) => {
    const e = s.requests[id];
    if (!e || e.status !== "awaiting_designer") return;
    e.status = "declined";
    await refreshDesignerView(s, e);
  });
}
chat.onAction("decline", async (action) => {
  await decline(action.value ?? "");
});

// ---- 预审结果「⋯」：重新预审 / 不需要设计 / 不再提醒 / 这次不发 ----
chat.onAction("review_more", async (action) => {
  const [cmd, arg] = action.value.split("|");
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
        if (e) addCorrection(s, { work_item_id: wid, req_name: e.review.req_name, review_id: e.review.id, kind: "no_design", before: e.review.pages_summary });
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
  return chat.permalink(ref);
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
    const pmId = q.pm_user ?? (await chat.userByEmail(q.req.pm_email))?.id;
    const link = q.pm_msg ? await permalink(q.pm_msg).catch(() => undefined) : undefined;
    const where = link ? `答复入口在这条消息里，点「逐条回复」就行：${link}` : q.req.doc_url ? `问题和选项在这份文档：${q.req.doc_url}` : "";
    return { pmId, pmName: q.req.pm_name, text: nudgeText(q.req.pm_name, q.sent_at, q.req.req_name, q.req.questions.map((x) => x.short), where) };
  }
  const it = readShadow()?.items[wid] as Record<string, any> | undefined;
  if (!it?.pm_email) throw new Error("这条需求没有记录产品是谁");
  const u = await chat.userByEmail(String(it.pm_email));
  // 「张三 (Zhang San)」这种只取前面的称呼
  const name = (u?.name || String(it.pm_email).split("@")[0]).replace(/\s*[（(].*$/, "");
  const shorts: string[] = it.pm_p0_requested ?? it.p0 ?? [];
  const where = it.pm_doc_url ? `问题和选项都在这份文档里，直接在文档里回复就行：${it.pm_doc_url}` : "";
  return { pmId: u?.id, pmName: name, text: nudgeText(name, it.pm_requested_at, String(it.name ?? wid), shorts, where) };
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
  const u = await chat.userByEmail(String(it.pm_email));
  const name = (u?.name || String(it.pm_email).split("@")[0]).replace(/\s*[（(].*$/, "");
  return { it, shorts, name, pmId: u?.id };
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
// ---- 看板上直接「发给产品」：预审准备好的问题先预览可改，确认后才发（和 Slack 弹框同一条路）----
/** 这条需求等你确认的那组问题 */
function pendingRequest(s: State, wid: string): ReqEntry | undefined {
  const viaReview = reqOf(s, s.reviews![wid]);
  if (viaReview?.status === "awaiting_designer") return viaReview;
  return Object.values(s.requests).find((q) => q.req.work_item_id === wid && q.status === "awaiting_designer");
}
async function sendPmPreview(wid: string): Promise<{ to: string; text: string }> {
  const e = pendingRequest(loadState(), wid);
  if (!e) throw new Error("这条没有等你确认的问题了");
  const text = e.req.questions
    .map((q) => [`【${q.short}】`, q.question, ...(q.options ?? []).map((o) => `- ${o}`), ...(q.suggest ? [`建议：${q.suggest}`] : [])].join("\n"))
    .join("\n\n");
  return { to: e.req.pm_name, text };
}
async function sendPmFromBoard(wid: string, text: string): Promise<string> {
  const questions = parseQuestions(text);
  if (!questions.length) throw new Error("至少留一个问题；一个都不想问就在 ⋯ 里选「这次不发给产品」");
  return withState(async (s) => {
    const e = pendingRequest(s, wid);
    if (!e) throw new Error("这条没有等你确认的问题了");
    noteP0Edits(s, e, questions);
    e.req.questions = questions;
    e.req.title = e.req.title.replace(/有 \d+ 处/, `有 ${questions.length} 处`);
    await sendToPm(s, e);
    if (e.status !== "sent_to_pm") throw new Error(`没发出去，${chat.name}私信里有报错，可以点「重试」`);
    return `已发给 ${e.req.pm_name}，产品点「逐条回复」就能答`;
  });
}

function parseQuestions(text: string): Question[] {
  return text
    .split(/\n\s*\n/)
    .map((b) => b.split("\n").map((l) => l.trim()).filter(Boolean))
    .filter((ls) => ls.length)
    .map((ls) => {
      const head = ls[0].match(/^【(.+)】$/);
      const body = head ? ls.slice(1) : ls;
      const isSug = (l: string) => /^建议[:：]/.test(l);
      const suggest = body.find(isSug)?.replace(/^建议[:：]\s*/, "").trim();
      const rest = body.filter((l) => !isSug(l));
      const options = rest.filter((l) => /^[-・•]\s*/.test(l)).map((l) => l.replace(/^[-・•]\s*/, "")).filter(Boolean);
      const question = rest.filter((l) => !/^[-・•]\s*/.test(l)).join("\n");
      return { short: head?.[1] ?? trunc(question.replace(/\s+/g, ""), 14), question, ...(options.length ? { options } : {}), ...(suggest ? { suggest } : {}) };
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
    if (e.status !== "sent_to_pm") throw new Error(`没发出去，${chat.name}私信里有报错，可以点「重试」`);
    return `已发给 ${name}，产品点「逐条回复」就能答，答复会自动回填`;
  });
}
async function nudge(wid: string, text: string): Promise<string> {
  return withState(async (s) => {
    const t = await nudgeTarget(s, wid);
    if (!t.pmId) throw new Error(`${chat.name}上找不到 ${t.pmName}`);
    await chat.sendText(t.pmId, text);
    (s.nudges ??= {})[wid] = [...(s.nudges[wid] ?? []), { at: new Date().toISOString(), to: t.pmName }];
    return `已私信 ${t.pmName}`;
  });
}

// ---- 产品点「逐条回复」→ 按问题生成的表单 ----
chat.onAction("reply", async (action) => {
  const e = loadState().requests[action.value ?? ""];
  if (!e) return;
  await chat.openForm(action, replyModal(e));
});

chat.onSubmit("reply_submit", { run: async (sub) => {
  await withState(async (s) => {
    const e = s.requests[sub.meta];
    if (!e) return;
    const v = sub.values;
    const answers: Answer[] = e.req.questions.map((q, i) => {
      const na = list(v, `q${i}_na`).length > 0;
      const choice = (q.options?.length ? str(v, `q${i}`) : undefined) ?? (na ? NA_ANSWER : undefined);
      const note = q.options?.length ? str(v, `q${i}_note`) : str(v, `q${i}`);
      return { short: q.short, question: q.question, ...(choice ? { choice } : {}), ...(note ? { note } : {}), ...(na ? { na } : {}) };
    });
    // 产品说这条 PRD 已经写了 / 不需要定：预审误报。改答复时不重复记
    if (e.origin === "review")
      for (const a of answers)
        if (a.na && !(e.answers ?? []).some((x) => x.short === a.short && x.na))
          addCorrection(s, { work_item_id: e.req.work_item_id, req_name: e.req.req_name, review_id: s.reviews![e.req.work_item_id]?.review.id, kind: "p0_not_needed", short: a.short, before: a.question, after: a.note });
    await finishAnswer(s, e, answers, str(v, "other"), sub.user);
  });
} });

/** 产品提交了答复，或到期按建议答案处理：落盘（定时任务回填文档）、更新两边消息、告诉你 */
async function finishAnswer(s: State, e: ReqEntry, answers: Answer[], other: string | undefined, by: string) {
  e.answers = answers;
  e.other = other ?? undefined;
  e.status = "answered";
  e.answered_at = now();
  e.answered_by = by;
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  writeFileSync(
    join(REPLIES, `${e.req.work_item_id}-${ts}.json`),
    JSON.stringify(
      {
        request_id: e.req.id,
        work_item_id: e.req.work_item_id,
        req_name: e.req.req_name,
        pm_name: e.req.pm_name,
        answered_by: by,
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
  e.answer_msg = undefined;
  const byDefault = by === "default";
  await toDesigner(s, {
    kind: "answer",
    key: e.req.id,
    wid: e.req.work_item_id,
    line: byDefault
      ? `⏰ ${e.req.pm_name} 到期没回，已按建议答案处理：${e.req.req_name}`
      : `💬 ${e.req.pm_name} 答复了：${e.req.req_name}（${answers.filter((a) => a.choice || a.note).length}/${answers.length} 条）`,
  });
}

// ---- 用你的 Slack 发的（PM_CHANNEL=slack-as-me）：隔一阵读一次私信，产品回了就先把答复对好，等你核对 ----
const AS_ME_EVERY = Number(process.env.AS_ME_POLL_MIN ?? 20) * 60_000;
let asMeBusy = false;
/** 读一条请求的私信回复并存下（读私信要起一次 Claude，不占着状态锁） */
async function readAsMe(e: ReqEntry): Promise<ReqEntry["as_me_reply"]> {
  const r = await readReplyAsMe(e.pm_msg!, e.req.questions);
  const reply = { replied: !!r.replied, at: r.at, answers: r.answers ?? [], checked_at: new Date().toISOString() };
  await withState(async (s) => {
    const x = s.requests[e.req.id];
    if (!x || x.status !== "sent_to_pm") return;
    x.as_me_reply = reply;
    await refreshDesignerView(s, x);
  });
  return reply;
}
async function checkAsMeReplies() {
  if (!AS_ME || asMeBusy) return;
  asMeBusy = true;
  try {
    const due = Object.values(loadState().requests).filter(
      (e) => e.status === "sent_to_pm" && e.pm_msg && !e.pm_msg.channel.includes("@") && Date.now() - Date.parse(e.as_me_reply?.checked_at ?? "1970") > AS_ME_EVERY,
    );
    // 一次只读一条，慢慢来，不集中占用量
    if (due[0]) await readAsMe(due[0]).catch((err) => console.error("[as-me] 读私信失败", err));
  } finally {
    asMeBusy = false;
  }
}

// ---- 只用看板（CHAT=none）：产品回你以后，在看板上把答复贴进来 ----
/** 这条需求正在等产品答复的那一组问题（最新发的） */
function waitingRequest(s: State, wid: string): ReqEntry | undefined {
  return Object.values(s.requests)
    .filter((r) => r.req.work_item_id === wid && r.status === "sent_to_pm")
    .sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? ""))[0];
}
async function recordAnswerFromBoard(wid: string, text: string): Promise<string> {
  return withState(async (s) => {
    const e = waitingRequest(s, wid);
    if (!e) throw new Error("这条需求现在没有在等产品答复的问题");
    const answers = parseAnswers(e, text);
    const n = answers.filter((a) => a.choice || a.note).length;
    if (!n) throw new Error("一条答复都没认出来：每段保留开头的【标题】，答复写在「答：」后面");
    await finishAnswer(s, e, answers, undefined, await getDesigner());
    return `已记下 ${n}/${answers.length} 条答复，可以按答复出稿了`;
  });
}

/** 发给产品后到期还没回：有建议答案的按建议处理，产品之后随时能改 */
async function applyDueDefaults(s: State) {
  // 只用看板、你手动转的文字：产品不知道「到期按建议处理」这条规矩，不自动处理。
  // 用你的 Slack 发（AS_ME）的消息里写了这条，照常处理
  if (BOARD_ONLY && !AS_ME) return;
  const today = bjDate();
  for (const e of Object.values(s.requests)) {
    if (e.status !== "sent_to_pm" || !e.due || today <= e.due || !e.pm_msg) continue;
    if (!e.req.questions.some((q) => q.suggest)) continue;
    const answers: Answer[] = e.req.questions.map((q) =>
      q.suggest ? { short: q.short, question: q.question, choice: q.suggest, by_default: true } : { short: q.short, question: q.question },
    );
    await reply(e.pm_msg, `${mdDate(e.due)} 前没收到答复，已按每条的建议答案处理，设计会按这个出稿。要改随时点「修改答复」。`);
    await finishAnswer(s, e, answers, undefined, "default");
    logEvent({ type: "pm_default", work_item_id: e.req.work_item_id, request_id: e.req.id, n: answers.filter((a) => a.by_default).length });
  }
}

// ---- 产品答复后：再问一句（设计写好问题、点发送才发）----
chat.onAction("followup", async (action) => {
  const e = loadState().requests[action.value ?? ""];
  if (e) await chat.openForm(action, followupModal(e.req));
});
chat.onSubmit("followup_submit", {
  validate: (sub) => (str(sub.values, "q") ? undefined : { q: "写一个问题" }),
  run: async (sub) => {
  const q = str(sub.values, "q")?.trim() ?? "";
  const opts = (str(sub.values, "o") ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
  if (!q) return;
  await withState(async (s) => {
    const parent = s.requests[sub.meta];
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
  },
});

// ---- 运行异常：重试 ----
chat.onAction("retry", async (action) => {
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
      // 汇总没发出去的：点重试就单独马上发
      else if (e?.status === "sent_to_pm" && !e.pm_msg && e.pm_user) {
        await deliverToPm(e, e.pm_user, await getDesigner()).catch((x) => console.error("[retry-pm]", x));
        if (e.pm_msg) for (const q of Object.values(s.pm_queue ?? {})) q.splice(0, q.length, ...q.filter((id) => id !== e.req.id));
      }
      note = e?.pm_msg ? `已发给 ${e.req.pm_name}` : e?.status === "sent_to_pm" ? `已排进 ${e.req.pm_name} 的汇总` : "还是没发出去，见新的报错";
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

/** 转交时按姓名 / 邮箱搜同事：聊天平台的成员列表缓存 6 小时 */
type Person = { name: string; email: string; title: string };
let peopleCache: { at: number; list: Person[] } | undefined;
async function people(): Promise<Person[]> {
  if (peopleCache && Date.now() - peopleCache.at < 6 * 3600_000) return peopleCache.list;
  const list: Person[] = await chat.listPeople();
  peopleCache = { at: Date.now(), list };
  return list;
}
async function searchPeople(q: string): Promise<Person[]> {
  const k = q.trim().toLowerCase();
  if (!k) return [];
  const me = DESIGNER_EMAIL.toLowerCase();
  const hit = (await people()).filter((p) => p.email.toLowerCase() !== me && [p.name, p.email.split("@")[0], p.title].some((x) => x.toLowerCase().includes(k)));
  const used = new Set((loadState().designers ?? []).map((d) => d.email.toLowerCase()));
  const score = (p: Person) =>
    (used.has(p.email.toLowerCase()) ? 0 : 8) + (/\bux\b|\bui\b|体验|交互|视觉/i.test(p.title) ? 0 : /设计|design/i.test(p.title) ? 1 : 3) + (p.name.toLowerCase().startsWith(k) || p.email.toLowerCase().startsWith(k) ? 0 : 1);
  return hit.sort((a, b) => score(a) - score(b)).slice(0, 8);
}

// Tog 的代理对话：研发、产品私信提问，交给设计 agent 作答
registerTog({ getDesigner, getDm });
registerDs(dsDeps, chat);
await chat.start();
watchJobs();
people().catch(() => {}); // 先把同事列表拉好，转交弹框里搜得快
startBoard({
  searchPeople,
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
  sendPmPreview,
  answerTemplate: async (wid) => {
    const e = waitingRequest(loadState(), wid);
    if (!e) throw new Error("这条需求现在没有在等产品答复的问题");
    // 用你的 Slack 发的：5 分钟内没读过就先读一次私信，把读到的答复填进模板
    let read = e.as_me_reply;
    if (AS_ME && e.pm_msg && !e.pm_msg.channel.includes("@") && Date.now() - Date.parse(read?.checked_at ?? "1970") > 5 * 60_000)
      read = await readAsMe(e).catch((err) => (console.error("[as-me]", err), read));
    return { to: e.req.pm_name, text: answerTemplateText(e, read?.answers), fromChat: !!read?.answers?.length };
  },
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
      case "refresh":
        return refreshAll();
      case "pass_review":
        return passReview(arg, JSON.parse(text || "{}"));
      case "share_review":
        return shareForReview(arg, JSON.parse(text || "{}"));
      case "redo":
        return redoDraft(arg, need("写一句意见再重出"));
      case "redo_missed": {
        const fb = need("写一句意见再重出");
        await noteMissed(arg, fb);
        return redoDraft(arg, fb);
      }
      case "correction_exam":
      case "correction_dismiss":
      case "correction_reopen":
        return withState(async (s) => {
          const c = s.corrections?.find((x) => x.id === arg);
          if (!c) throw new Error("找不到这条纠正记录");
          c.status = act === "correction_exam" ? "exam" : act === "correction_dismiss" ? "dismissed" : "new";
          return act === "correction_exam"
            ? "已选进考题：下次复盘时在 Claude 里说「把选中的错题做成考题」"
            : act === "correction_dismiss"
              ? "已标为不算预审的错"
              : "已放回待复盘";
        });
      case "retry":
        return retryDraft(arg);
      case "cancel":
        return cancelDraft(arg);
      case "nudge":
        return nudge(arg, need("消息不能为空"));
      case "sendpm":
        return sendPmFromBoard(arg, need("至少留一个问题"));
      case "record_answer":
        return recordAnswerFromBoard(arg, need("把产品的答复贴进来"));
      case "decline_pm": {
        const e = pendingRequest(loadState(), arg);
        if (!e) throw new Error("这条没有等你确认的问题了");
        await decline(e.req.id);
        return "这次不发给产品了";
      }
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
      case "handoff": {
        let input: HandoffInput;
        try {
          input = JSON.parse(text ?? "{}");
        } catch {
          throw new Error("内容不对");
        }
        return handoffFromBoard(arg, input);
      }
      case "unhandoff":
        return unhandoff(arg);
      case "ds_plan": {
        // arg：<条目 id>|current / next；不带迭代的是「重试」，沿用上次选的
        const [id, plan] = arg.split("|");
        const msg = await withState(async (s) => planDsItem(s, id, plan === "current" || plan === "next" ? plan : undefined));
        kickMeegle();
        return msg;
      }
      case "ds_drop":
        return withState(async (s) => dropDsItem(s, arg));
      case "ds_backflow":
      case "ds_backflow_skip": {
        const [id, wid] = arg.split("|");
        const s0 = loadState();
        const it = s0.ds_backlog?.items[id];
        const bf = it?.backflow?.[wid];
        if (!it || !bf || bf.state !== "pending") throw new Error("这条已经处理过了，刷新一下");
        let msg = "这个需求不换了";
        if (act === "ds_backflow") {
          const d = latestDraft(s0, wid);
          if (!d) throw new Error("这个需求没有能重出的稿子");
          msg = await redoDraft(d.job.id, backflowFeedback(it));
          if (/已经处理过/.test(msg)) throw new Error("这份稿子现在不能重出（在出稿中或已处理），出完后再点");
        }
        await withState(async (s) => {
          const x = s.ds_backlog?.items[id]?.backflow?.[wid];
          if (x) x.state = act === "ds_backflow" ? "redone" : "skip";
        });
        logEvent({ type: "ds_backflow", id, work_item_id: wid, action: act === "ds_backflow" ? "redo" : "skip" });
        return msg;
      }
      case "sched_review_ack": {
        const n = reviewNudge();
        if (!n || n.iteration !== arg) throw new Error("这个迭代现在不用看排期了，刷新一下");
        await withState(async (s) => {
          (s.sched_reviews ??= {})[arg] = { at: new Date().toISOString(), ids: n.itemIds };
        });
        // 存下「看过了」之后再算：剩下的原因（比如还没解决的冲突）不再重复私信，出现新情况才再发
        const after = reviewNudge();
        await withState(async (s) => {
          (s.review_pings ??= {})[arg] = after ? nudgeSig(after) : "";
        });
        return `已记下 ${Number(arg.slice(5, 7))}.${arg.slice(8, 10)} 迭代的排期看过了，之后有新情况再提醒`;
      }
      case "leave_add": {
        let input: { start?: string; end?: string; note?: string };
        try {
          input = JSON.parse(text ?? "{}");
        } catch {
          throw new Error("内容不对");
        }
        return leaveAdd(input);
      }
      case "leave_del":
        return leaveDel(arg);
      case "set_schedule": {
        let input: SetSchedInput;
        try {
          input = JSON.parse(text ?? "{}");
        } catch {
          throw new Error("内容不对");
        }
        return setSchedule(arg, input);
      }
      case "meegle_schedule": {
        const x = suggestFor(arg);
        if (!x) throw new Error("找不到这条的建议排期，刷新一下再试");
        return scheduleToMeegle([x]);
      }
      case "meegle_schedule_all":
        return scheduleToMeegle(
          suggestAll().filter((x) => {
            const w = loadState().sched_writes?.[x.id];
            return !(w && w.meegle !== "failed" && w.start === x.start && w.end === x.end);
          }),
        );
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
