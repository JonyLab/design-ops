// 设计系统待优化：一条从「发现」到「以后的稿子不再缺」的流程。
//   发现：每周一定时任务 ds-backlog-weekly 写 outbox/ds_backlog-<周>.json（附对设计系统的影响评估）
//   过目：机器人私信清单，设计师改、删、确认 → 进待办池（只在看板上，不建 Meegle 单）
//   排进迭代：看板上选本迭代 / 下个迭代，这时才在 Meegle 建个人需求（Meegle 要求必填迭代）
//   开工：看板一键开 Claude 对话——出组件方案（Claude Design）或改 设计系统仓库 代码
//   发布：Meegle 完成后，设计系统发了新版才算生效；没发就提醒
//   回流：生效后写进 Tog 知识库；还在进行中、手拼过这个的需求，看板上一键「换新组件重出」
//   验证生效：之后的周整理检查发布后的新稿子，不再出现记「已生效」，又出现记「修了没生效」
// 待办池健康度：8 周没再出现、也没人动的自动归档（再出现回到池里），清单顶部写池子大小和最久等了几周。
// 只取纯数据结构：看板也引用本文件，不能因此去连聊天平台；聊天连接由 index.ts 传进 registerDs
import { actions, btn, ctx, list, md, str, type Block, type Field, type Form, type Messenger } from "./chat/model";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addKnowledge, KB_GENERAL } from "./knowledge";
import { MEEGLE_OPS, kickMeegle } from "./meegle";
import { BASE, DESIGN_REPO, loadState, logEvent, meegleUrl, stamp, trunc, writeJsonAtomic } from "./store";
import type { DsBatch, DsGap, DsImpact, DsItem, MeegleOp, MeegleOpResult, MsgRef, State } from "./types";

export const DS_PREFIX = "【设计系统】";
/** 设计系统仓库（看板「开工」在这里开 Claude 对话），见 config.env 的 DESIGN_REPO */
export const CONSOLE_DS = DESIGN_REPO;
const MEEGLE_URL = (id: string) => meegleUrl(id) ?? "";
const SRC: Record<DsGap["evidence"][number]["source"], string> = { canvas: "出稿缺口", ux_check: "体验体检", tog: "Tog 答问", audit: "设计系统自查" };
const ARCHIVE_DAYS = 56;
const DAY = 86400_000;

type Deps = {
  post(channel: string, text: string, blocks: Block[]): Promise<MsgRef>;
  update(ref: MsgRef | undefined, text: string, blocks: Block[]): Promise<unknown>;
  getDm(): Promise<string>;
  withState<T>(fn: (s: State) => Promise<T>): Promise<T>;
};

const store = (s: State) => (s.ds_backlog ??= { batches: {}, items: {} });
const reqsOf = (ev: DsGap["evidence"]) => new Set(ev.map((e) => e.wid ?? e.req).filter(Boolean) as string[]);
const weeks = (iso: string) => Math.floor((Date.now() - Date.parse(iso)) / (7 * DAY));

function evidenceLine(ev: DsGap["evidence"]): string {
  const by = new Map<string, string[]>();
  for (const e of ev) {
    const k = SRC[e.source] ?? e.source;
    const where = e.req ? trunc(e.req, 14) : e.source === "audit" ? "设计系统" : "";
    if (where) (by.get(k) ?? by.set(k, []).get(k)!).push(where);
  }
  return [...by.entries()].map(([k, v]) => `${k}：${[...new Set(v)].join("、")}`).join(" · ");
}

/** 影响一行：改哪层、哪里、现有多少处、会不会改掉现有页面 */
export function impactLine(i: DsImpact | undefined): string {
  if (!i) return "影响：没评估";
  return `影响：${i.layer} · ${i.where}${i.usages ? ` · 现有 ${i.usages} 处在用` : ""}${i.breaking ? " · ⚠️ 会改变现有页面" : " · 不影响现有页面"}`;
}

/** 出处合并进条目：新需求才加次数、刷新「最近出现」；归档的回到池里 */
function mergeEvidence(it: DsItem, ev: DsGap["evidence"]): number {
  const had = reqsOf(it.evidence);
  const fresh = ev.filter((e) => !had.has((e.wid ?? e.req) as string));
  if (!fresh.length) return 0;
  it.evidence = [...it.evidence, ...fresh];
  it.hits = reqsOf(it.evidence).size || it.hits;
  it.last_seen = new Date().toISOString();
  if (it.status === "archived") Object.assign(it, { status: "backlog", archived_at: undefined });
  return reqsOf(fresh).size;
}

export function poolStats(s: State) {
  const pool = Object.values(s.ds_backlog?.items ?? {}).filter((x) => x.status === "backlog");
  const oldest = pool.reduce((m, x) => Math.max(m, weeks(x.at)), 0);
  return { n: pool.length, oldest };
}

const STATUS: Record<DsItem["status"], string> = {
  backlog: "📥 进了待办池",
  queued: "⏳ 建单中",
  filed: "✅ 已建单",
  failed: "⚠️ 没建上",
  dropped: "已去掉",
  archived: "已归档",
};

/** 每周清单消息 */
export function dsBatchBlocks(b: DsBatch, s: State): Block[] {
  const items = store(s).items;
  const pool = poolStats(s);
  const poolLine = pool.n ? `待办池现在 ${pool.n} 条，最久的等了 ${pool.oldest} 周。` : "";
  const head =
    b.status === "pending"
      ? `*🧩 设计系统待优化 · ${b.id}*\n这周新发现 ${b.items.length} 条。点「过目」可以改、可以去掉，确认后进看板的待办池，排进迭代时才建 Meegle 单。${poolLine}`
      : b.status === "skipped"
        ? `*🧩 设计系统待优化 · ${b.id}*\n这周不提了（或已被新一周的清单代替）。`
        : `*🧩 设计系统待优化 · ${b.id}*\n${poolLine}`;
  const blocks: Block[] = [md(head)];
  b.items.forEach((g, i) => {
    const it = items[g.id];
    const mine = it?.batch === b.id;
    const st = b.status === "sent" && mine ? `  ${STATUS[it.status]}${it.meegle_id ? ` <${MEEGLE_URL(it.meegle_id)}|在 Meegle 里看>` : ""}` : "";
    blocks.push(md(`*${i + 1}. ${mine ? it.title : g.title}*　\`${g.kind}\` · ${g.priority} · ${reqsOf(g.evidence).size || 1} 个需求${st}\n${trunc(mine ? it.detail : g.detail, 400)}`));
    const im = g.impact ? `${impactLine(g.impact)}\n建议改法：${g.impact.approach}${g.impact.risk ? `\n连锁影响：${g.impact.risk}` : ""}` : impactLine(undefined);
    blocks.push(ctx(trunc([im, evidenceLine(g.evidence)].filter(Boolean).join("\n"), 2900)));
  });
  const name = (id: string) => {
    const it = items[id];
    return it ? (it.meegle_id ? `<${MEEGLE_URL(it.meegle_id)}|${it.title}>` : it.title) : id;
  };
  if (b.regressed?.length) blocks.push(md(`*⚠️ 修了没生效*（发布后的新稿子里又出现了）\n${b.regressed.map((a) => `• ${name(a.id)}：${evidenceLine(a.evidence)}`).join("\n")}`));
  if (b.verified?.length) blocks.push(md(`*✅ 确认生效*（发布后的新稿子里不再出现）\n${b.verified.map((id) => `• ${name(id)}`).join("\n")}`));
  if (b.also?.length) blocks.push(md(`*之前记过、这周又出现的*（已合并出处，次数会加）\n${b.also.map((a) => `• ${name(a.id)}：${evidenceLine(a.evidence)}`).join("\n")}`));
  if (b.status === "pending" && b.items.length)
    blocks.push(actions([btn("ds_file", "过目", b.id, true), btn("ds_skip", "这周不提", b.id)]));
  return blocks;
}

/** 过目表单：每条一个「放进待办池」勾选、标题、说明 */
export function dsModal(b: DsBatch): Form {
  const fields: Field[] = [{ t: "md", text: "确认后进看板「设计系统待优化」的待办池，不建 Meegle 单；你在看板上把某条排进迭代时，才建成你名下的个人需求。去掉勾选的以后不再提。" }];
  b.items.forEach((g, i) => {
    fields.push({
      t: "checks",
      id: `k${i}`,
      label: `${i + 1}. ${g.kind} · ${g.priority}${g.impact?.breaking ? " · ⚠️ 会改变现有页面" : ""}`,
      hint: `${impactLine(g.impact)}${g.impact ? `；建议改法：${g.impact.approach}` : ""}`,
      options: [{ text: "放进待办池", value: "1" }],
      initial: ["1"],
      optional: true,
    });
    fields.push({ t: "text", id: `t${i}`, label: "标题", initial: g.title });
    fields.push({ t: "text", id: `d${i}`, label: "问题和建议", multiline: true, initial: g.detail });
  });
  return { id: "ds_file_submit", meta: b.id, title: "设计系统待优化", submit: "放进待办池", close: "取消", fields };
}

/** 待办池健康度：8 周没再出现、也没排进迭代的归档 */
function archiveStale(s: State): string[] {
  const out: string[] = [];
  for (const x of Object.values(store(s).items)) {
    if (x.status !== "backlog" || Date.now() - Date.parse(x.last_seen || x.at) < ARCHIVE_DAYS * DAY) continue;
    Object.assign(x, { status: "archived", archived_at: new Date().toISOString() });
    out.push(x.id);
  }
  if (out.length) logEvent({ type: "ds_archived", items: out });
  return out;
}

/** 定时任务写来的清单：合并出处、记生效结果、存下新条目、私信过目。同一周重复写只更新还没过目的那份 */
export async function ingestDsBacklog(s: State, raw: DsBatch, deps: Deps) {
  const st = store(s);
  const old = st.batches[raw.id];
  if (old && old.status !== "pending") return;
  const known = st.items;
  const at = new Date().toISOString();
  // 旧条目又出现：合并出处；已建单的在原单下追加评论（同一份清单只在第一次收到时做）
  const also = (raw.also ?? []).filter((a) => known[a.id] && known[a.id].status !== "dropped" && a.evidence?.length);
  if (!old)
    for (const a of also) {
      const it = known[a.id];
      const n = mergeEvidence(it, a.evidence);
      if (n && it.meegle_id) {
        const opId = `ds-${a.id}-c-${stamp()}`;
        const lines = a.evidence.map((e) => `- ${SRC[e.source] ?? e.source}${e.req ? `「${e.req}」` : ""}：${e.text}`);
        writeJsonAtomic(join(MEEGLE_OPS, `${opId}.json`), { id: opId, work_item_id: it.meegle_id, req_name: it.title, comment: { content: [`设计周整理 ${raw.id}：这个问题又出现在新需求里`, ...lines].join("\n") }, created_at: at } satisfies MeegleOp);
      }
    }
  const verified = (raw.verified ?? []).filter((id) => known[id]?.live_at);
  const regressed = (raw.regressed ?? []).filter((r) => known[r.id]?.live_at && r.evidence?.length);
  for (const id of verified) Object.assign(known[id], { effect: "verified", effect_note: `${raw.id} 确认` });
  for (const r of regressed) Object.assign(known[r.id], { effect: "regressed", effect_note: `${raw.id}：${evidenceLine(r.evidence)}` });
  const items = (raw.items ?? []).filter((g) => g?.id && g.title && !known[g.id]).slice(0, 5);
  const b: DsBatch = { id: raw.id, at, items, also, verified, regressed, status: "pending", msg: old?.msg };
  st.batches[raw.id] = b;
  // 之前没过目的清单作废：新清单会重新列出还没处理的条目
  for (const x of Object.values(st.batches)) {
    if (x.id === b.id || x.status !== "pending") continue;
    x.status = "skipped";
    if (x.msg) await deps.update(x.msg, `设计系统待优化 · ${x.id}`, dsBatchBlocks(x, s)).catch(() => {});
  }
  const archived = archiveStale(s);
  logEvent({ type: "ds_backlog", batch: b.id, items: items.map((g) => g.id), also: also.map((a) => a.id), verified, regressed: regressed.map((r) => r.id), archived });
  if (!items.length && !regressed.length) {
    if (!items.length) b.status = "sent";
    return;
  }
  const text = `设计系统待优化 · ${b.id}：${items.length} 条新发现${regressed.length ? `，${regressed.length} 条修了没生效` : ""}`;
  if (b.msg) await deps.update(b.msg, text, dsBatchBlocks(b, s));
  else b.msg = await deps.post(await deps.getDm(), text, dsBatchBlocks(b, s));
}

function bodyOf(it: DsItem): string {
  const ev = it.evidence.map((e) => `- ${SRC[e.source] ?? e.source}${e.req ? `「${e.req}」` : ""}${e.wid && /^\d+$/.test(e.wid) ? `（[${e.wid}](${MEEGLE_URL(e.wid)})）` : ""}：${e.text}`);
  const i = it.impact;
  const im = i
    ? ["**对设计系统的影响**", `- 改哪里：${i.layer} · ${i.where}`, `- 现有用到：${i.usages} 个文件`, `- 现有页面：${i.breaking ? "会变（要迁移或逐页确认）" : "不受影响"}`, `- 建议改法：${i.approach}`, ...(i.risk ? [`- 连锁影响：${i.risk}`] : []), ""]
    : [];
  return [`**类型**：${it.kind}`, "", it.detail, "", ...im, "**出现在**", ...ev, "", `_设计周整理 ${it.batch} 发现 · 设计师排进迭代_`].join("\n");
}

/** 过目确认：勾了的进待办池，没勾的记为去掉 */
export function fileDsBatch(s: State, batchId: string, edits: { keep: boolean; title: string; detail: string }[]): number {
  const st = store(s);
  const b = st.batches[batchId];
  if (!b || b.status !== "pending") throw new Error("这份清单已经处理过了");
  const at = new Date().toISOString();
  let n = 0;
  b.items.forEach((g, i) => {
    const e = edits[i] ?? { keep: true, title: g.title, detail: g.detail };
    st.items[g.id] = {
      id: g.id,
      title: e.title.trim() || g.title,
      kind: g.kind,
      detail: e.detail.trim() || g.detail,
      priority: g.priority,
      impact: g.impact,
      evidence: g.evidence,
      hits: reqsOf(g.evidence).size || 1,
      batch: b.id,
      last_seen: at,
      status: e.keep ? "backlog" : "dropped",
      at,
    };
    if (e.keep) n++;
  });
  b.status = "sent";
  logEvent({ type: "ds_backlog_reviewed", batch: b.id, kept: n, dropped: b.items.length - n });
  return n;
}

/** 看板「排进本迭代 / 下个迭代」：这时才建 Meegle 个人需求；没建上的重试也走这里 */
export function planDsItem(s: State, id: string, plan: "current" | "next" | undefined): string {
  const it = store(s).items[id];
  if (!it || !["backlog", "failed", "archived"].includes(it.status)) throw new Error("这条已经排过了，刷新一下");
  const p = plan ?? it.plan ?? "next";
  const opId = `ds-${id}-${stamp()}`;
  const op: MeegleOp = { id: opId, work_item_id: "", req_name: it.title, create: { name: `${DS_PREFIX}${it.title}`, description: bodyOf(it), priority: it.priority, iteration: p }, created_at: new Date().toISOString() };
  writeJsonAtomic(join(MEEGLE_OPS, `${opId}.json`), op);
  Object.assign(it, { status: "queued", plan: p, op_id: opId, meegle_error: undefined, archived_at: undefined });
  logEvent({ type: "ds_planned", id, plan: p });
  return `「${trunc(it.title, 16)}」排进${p === "current" ? "本" : "下个"}迭代，正在建 Meegle 单，好了看板上会显示`;
}

export function dropDsItem(s: State, id: string): string {
  const it = store(s).items[id];
  if (!it || it.status !== "backlog") throw new Error("只有待办池里的能移出");
  Object.assign(it, { status: "dropped" });
  logEvent({ type: "ds_dropped", id });
  return `「${trunc(it.title, 16)}」移出待办池，以后不再提`;
}

/** Meegle 回写结果：是设计系统待优化的单就处理掉、返回 true */
export async function applyDsResult(s: State, r: MeegleOpResult, deps: Deps): Promise<boolean> {
  if (!r.id.startsWith("ds-")) return false;
  const it = Object.values(store(s).items).find((x) => x.op_id === r.id);
  if (!it) return true;
  if (r.status === "ok" && r.created_id) {
    Object.assign(it, { status: "filed", meegle_id: String(r.created_id), filed_at: r.finished_at ?? new Date().toISOString(), meegle_error: undefined });
  } else {
    Object.assign(it, { status: "failed", meegle_error: r.error ?? String(r.create ?? "没建上") });
    await deps
      .post(await deps.getDm(), "设计系统单没建上", [md(`*⚠️ 「${it.title}」没建上 Meegle 单*\n${it.meegle_error}\n在看板「设计系统待优化」里可以重试。`)])
      .catch(() => {});
  }
  return true;
}

/** 看板刷新时一起同步状态的单：wid 用 ds:<id> 区分；已生效两周以上的不再同步 */
export function dsSyncItems(s: State) {
  return Object.values(s.ds_backlog?.items ?? {})
    .filter((x) => x.meegle_id && x.status === "filed" && !(x.live_at && Date.now() - Date.parse(x.live_at) > 14 * DAY))
    .map((x) => ({ wid: `ds:${x.id}`, mid: x.meegle_id!, watch_done: false }));
}
export function applyDsSync(s: State, wid: string, x: { meegle_nodes?: { name: string }[]; iteration?: string | null }, at: string): boolean {
  if (!wid.startsWith("ds:")) return false;
  const it = s.ds_backlog?.items[wid.slice(3)];
  if (!it) return true;
  if ("iteration" in x) it.iteration = x.iteration ?? null;
  if (Array.isArray(x.meegle_nodes)) {
    Object.assign(it, { meegle_node: x.meegle_nodes.map((n) => n.name).join("、") || "Finished", meegle_node_at: at });
    if (isDone(it)) it.done_at ??= at;
    else if (!it.live_at) Object.assign(it, { done_at: undefined, done_notice: undefined });
  }
  return true;
}
export const isDone = (x: DsItem) => x.status === "filed" && /finish|完成|done/i.test(x.meegle_node ?? "");

/** 出稿画布用的设计系统（Claude Design 里那份）最近一次发布时间：出稿助手每小时查一次版本写进 ds-sync.json，版本号开头是发布时的秒数 */
function dsPublishedAt(): number | undefined {
  try {
    const m = JSON.parse(readFileSync(join(BASE, "ds-sync.json"), "utf8")) as Record<string, { version?: string }>;
    const t = Object.values(m).map((x) => Number(String(x.version ?? "").split("-")[0]) * 1000).filter((x) => x > 0);
    return t.length ? Math.max(...t) : undefined;
  } catch {
    return undefined;
  }
}
/** 改完了但设计系统还没发新版：出稿助手仍用旧版，缺口会继续出现。看板上显示「待发布设计系统」 */
export function needsPublish(x: DsItem): boolean {
  if (!x.done_at || x.live_at) return false;
  const pub = dsPublishedAt();
  return !pub || pub < Date.parse(x.done_at);
}

/** 回流：生效后哪些还在进行中的需求手拼过它（出处里的需求、最新一份稿子还没完成）；已过稿的另列（研发可能照手拼版开发） */
function backflowTargets(s: State, it: DsItem, passed: string[] = []): Record<string, { name: string; state: "pending" }> {
  const out: Record<string, { name: string; state: "pending" }> = {};
  for (const wid of reqsOf(it.evidence.filter((e) => e.wid && e.source !== "audit").map((e) => ({ ...e, req: undefined })))) {
    const e = s.reviews?.[wid];
    if (!e || e.no_design) continue;
    const ids = (e.drafts ?? []).filter((id) => s.drafts?.[id] && s.drafts[id].status !== "cancelled");
    const last = ids.length ? s.drafts![ids[ids.length - 1]] : undefined;
    if (!last) continue;
    if (last.stage === "已完成") {
      passed.push(e.review.req_name ?? e.review.title);
      continue;
    }
    out[wid] = { name: e.review.req_name ?? e.review.title, state: "pending" };
  }
  return out;
}

/**
 * 刷新同步后：
 * - 新完成、设计系统还没发新版的，私信提醒发布一次；
 * - 发了新版的记为生效：写进 Tog 知识库，列出可以回流的需求并私信。
 */
export async function dsDoneNotice(s: State, deps: Deps) {
  const items = Object.values(s.ds_backlog?.items ?? {}).filter((x) => x.done_at && !x.live_at);
  const remind: DsItem[] = [];
  const live: DsItem[] = [];
  for (const x of items) {
    if (!needsPublish(x)) live.push(x);
    else if (!x.done_notice) remind.push(x);
  }
  for (const x of remind) x.done_notice = "sent";
  if (remind.length)
    await deps
      .post(await deps.getDm(), "设计系统改完了，记得发布新版", [
        md(`*🧩 Meegle 上标了完成，但出稿用的设计系统还是旧版*\n${remind.map((x) => `• ${x.title}${x.meegle_id ? ` <${MEEGLE_URL(x.meegle_id)}|Meegle>` : ""}`).join("\n")}\n把 设计系统仓库 的改动同步到 Claude Design 里的设计系统、再跑 \`scripts/deploy-bot.sh\`，出稿助手和 Tog 才会用上；在那之前，这些缺口会继续出现在新稿子里。`),
      ])
      .catch((err) => console.error("[ds] 完成提醒发送失败", err));
  if (!live.length) return;
  const at = new Date().toISOString();
  const lines: string[] = [];
  for (const x of live) {
    const passed: string[] = [];
    Object.assign(x, { done_notice: "live", live_at: at, backflow: backflowTargets(s, x, passed) });
    try {
      addKnowledge({
        wid: KB_GENERAL,
        question: `设计系统里「${x.title}」这件事现在怎么做？以前稿子里是手拼的`,
        answer: `有了（${at.slice(0, 10)} 发布）。${x.impact ? `${x.impact.where}：${x.impact.approach}。` : ""}新页面直接用设计系统里的，不要再手拼；已经手拼的老页面开发时一并换掉。`,
        by: "设计系统待优化（自动）",
      });
    } catch (err) {
      console.error("[ds] 写知识库失败", err);
    }
    const bf = Object.values(x.backflow ?? {});
    lines.push(
      `• *${x.title}*${bf.length ? `：${bf.length} 个进行中的需求手拼过，可以换成新组件重出（${bf.map((b) => trunc(b.name, 12)).join("、")}）` : "：没有进行中的需求要重出"}` +
        (passed.length ? `\n　已过稿、研发可能照手拼版在做：${passed.map((n) => trunc(n, 16)).join("、")}——需要的话在 Meegle 提醒研发换成新组件` : ""),
    );
  }
  logEvent({ type: "ds_live", items: live.map((x) => x.id) });
  await deps
    .post(await deps.getDm(), "设计系统新版已生效", [md(`*✅ 设计系统新版已生效*\n${lines.join("\n")}\nTog 以后会照新组件答研发。要换的需求在看板「设计系统待优化」里点「换新组件重出」。`)])
    .catch((err) => console.error("[ds] 生效通知发送失败", err));
}

/** 回流的重出意见 */
export function backflowFeedback(it: DsItem): string {
  return `设计系统已经有了「${it.title}」${it.impact ? `（${it.impact.where}：${it.impact.approach}）` : ""}。只把稿子里之前手拼顶上的那部分换成设计系统里的，其他设计不动。`;
}

/** 看板「开工」：在设计系统仓库里开一个 Claude 对话的开场白 */
export function startPrompt(it: DsItem, what: "design" | "code"): string {
  const reqs = [...new Set(it.evidence.filter((e) => e.req).map((e) => e.req!))].slice(0, 6).join("、");
  const imp = it.impact ? `\n影响评估：${impactLine(it.impact)}；建议改法：${it.impact.approach}${it.impact.risk ? `；连锁影响：${it.impact.risk}` : ""}` : "";
  const head = `设计系统待优化「${it.title}」（${it.kind}${it.meegle_id ? `，Meegle ${it.meegle_id}` : ""}）。\n${it.detail}${imp}\n出现在：${reqs || "设计系统自查"}。`;
  return what === "design"
    ? `${head}\n\n先出设计方案，不改代码：用 Claude Design 在团队的设计系统下开一张画布，画出这个组件或写法的各种状态、变体和 2～3 个真实用法（参照上面需求里手拼的版本），批注里写清和现有相近组件的分工。出完给我链接，我看过再改代码。`
    : `${head}\n\n现在改代码：先 Grep 出现有用到的地方确认波及面；会改变现有页面的，按不破坏现有页面的办法改（新增可选参数、只对新页面生效），列出要迁移的页面；同步更新设计系统规范（DS_SKILL_DIR）。改完跑类型检查和相关测试，提交前给我看 diff。最后提醒我：同步 Claude Design 里的设计系统、跑 design-ops 的 scripts/deploy-bot.sh（Tog 读的规范跟着更新），并在 Meegle 把单子点完成。`;
}

/** 启动时：之前「不排迭代直接建单」失败的条目放回待办池 */
export function migrateDs(s: State) {
  const st = s.ds_backlog;
  if (!st) return;
  for (const x of Object.values(st.items) as (DsItem & { evidence?: DsItem["evidence"] })[]) {
    if (!x.evidence) {
      const g = st.batches[x.batch]?.items.find((y) => y.id === x.id);
      Object.assign(x, { evidence: g?.evidence ?? [], impact: x.impact ?? g?.impact, last_seen: x.last_seen ?? x.at });
    }
    if (x.status === "failed" && /必填迭代/.test(x.meegle_error ?? "")) Object.assign(x, { status: "backlog", meegle_error: undefined, op_id: undefined });
  }
}

export function registerDs(deps: Deps, chat: Messenger) {
  void deps.withState(async (s) => migrateDs(s));
  chat.onAction("ds_file", async (a) => {
    const b = loadState().ds_backlog?.batches[a.value];
    if (!b || b.status !== "pending") return;
    await chat.openForm(a, dsModal(b));
  });
  chat.onAction("ds_skip", async (a) => {
    await deps.withState(async (s) => {
      const b = s.ds_backlog?.batches[a.value];
      if (!b || b.status !== "pending") return;
      b.status = "skipped";
      await deps.update(b.msg, `设计系统待优化 · ${b.id}`, dsBatchBlocks(b, s));
    });
  });
  chat.onSubmit("ds_file_submit", {
    run: async (sub) => {
      const v = sub.values;
      const n = loadState().ds_backlog?.batches[sub.meta]?.items.length ?? 0;
      const edits = Array.from({ length: n }, (_, i) => ({ keep: list(v, `k${i}`).length > 0, title: str(v, `t${i}`) ?? "", detail: str(v, `d${i}`) ?? "" }));
      await deps.withState(async (s) => {
        fileDsBatch(s, sub.meta, edits);
        const b = s.ds_backlog!.batches[sub.meta];
        await deps.update(b.msg, `设计系统待优化 · ${b.id}`, dsBatchBlocks(b, s));
      });
    },
  });
}

export { kickMeegle };
