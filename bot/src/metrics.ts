// 流水线指标：从机器人状态和周报事件里算，看板「流水线指标」页用。只读，不写任何文件。
// 口径：
// - 一次通过：快审通过的稿子，往前追到第一次出稿，中间没有被设计点过「重出」（质检自动补出、失败重试不算重出）
// - 产品回复 P0：发给产品 → 产品提交答复
// - AI 出稿用时：出稿任务排队 → 出稿结果回来
// - 出稿到快审通过：这份稿第一次排队 → 快审通过（含重出的来回）
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BASE, isTest, loadState, readShadow } from "./store";
import type { Correction, CorrectionKind, DraftEntry, DraftJob, State } from "./types";

const DAY = 86_400_000;
const WINDOW_DAYS = 30;

/** 机器人记的时间有三种写法：2026/11/17 11:35:14（北京时间）、2026-11-17 16:20（北京时间）、ISO */
export function ts(s?: string): number | undefined {
  if (!s) return undefined;
  let m = s.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (m) {
    const p = (x: string | undefined, n = 2) => (x ?? "0").padStart(n, "0");
    return Date.parse(`${m[1]}-${p(m[2])}-${p(m[3])}T${p(m[4])}:${m[5]}:${p(m[6])}+08:00`);
  }
  const v = Date.parse(s);
  return Number.isNaN(v) ? undefined : v;
}
function median(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const a = [...xs].sort((x, y) => x - y);
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}
const hours = (ms: number) => (ms < 3600_000 ? `${Math.round(ms / 60_000)} 分钟` : `${(ms / 3600_000).toFixed(1)} 小时`);
const days = (ms: number) => (ms < DAY ? hours(ms) : `${(ms / DAY).toFixed(1)} 天`);

export type Tile = { label: string; value: string; sub: string; tip: string; warn?: boolean };
export type Metrics = { tiles: Tile[]; week: { label: string; n: number }[]; since?: string; note?: string };

const designerRedo = (j: DraftJob) => !!j.redo_of && j.attempt === 1 && !j.qc_fix && !!j.feedback;

export function computeMetrics(showTest = false, s: State = loadState()): Metrics {
  const now = Date.now();
  const from = now - WINDOW_DAYS * DAY;
  const keep = (wid: string) => showTest || !isTest(wid);
  const drafts = s.drafts ?? {};
  const real = (d: DraftEntry) => keep(d.job.work_item_id) && d.job.mode !== "share" && !!d.job.review_id;
  const tiles: Tile[] = [];

  // 稿子链：从快审通过的那份往前追到第一次出稿
  const chainOf = (d: DraftEntry) => {
    const out = [d];
    for (let cur = d; cur.job.redo_of && drafts[cur.job.redo_of]; ) out.push((cur = drafts[cur.job.redo_of]));
    return out;
  };
  const approved = Object.values(drafts).filter((d) => real(d) && d.approved_at && (ts(d.approved_at) ?? 0) >= from);
  const chains = approved.map(chainOf);
  const firstPass = chains.filter((c) => !c.some((d) => designerRedo(d.job))).length;
  const redos = chains.reduce((n, c) => n + c.filter((d) => designerRedo(d.job)).length, 0);
  tiles.push({
    label: "快审一次通过",
    value: chains.length ? `${Math.round((firstPass / chains.length) * 100)}%` : "—",
    sub: chains.length ? `${chains.length} 份稿里 ${firstPass} 份没重出就过了；平均每份重出 ${(redos / chains.length).toFixed(1)} 次` : "还没有快审通过的稿子",
    tip: "快审通过的稿子里，没被你点过「重出」的比例。质检自动补出、出稿失败重试不算重出。看的是 AI 出稿的命中率",
  });

  const lead = chains
    .map((c) => (ts(c[0].approved_at) ?? 0) - (ts(c[c.length - 1].job.created_at) ?? 0))
    .filter((x) => x > 0);
  const ml = median(lead);
  tiles.push({
    label: "开始出稿到快审通过",
    value: ml !== undefined ? days(ml) : "—",
    sub: lead.length ? `中位数 · ${lead.length} 份稿，含重出的来回` : "还没有快审通过的稿子",
    tip: "从点「开始出稿」排队，到点「快审通过」，中间重出几次都算在里面",
  });

  const runs = Object.values(drafts)
    .filter((d) => real(d) && d.result?.status === "ok" && (ts(d.result.finished_at) ?? 0) >= from)
    .map((d) => (ts(d.result!.finished_at) ?? 0) - (ts(d.job.created_at) ?? 0))
    .filter((x) => x > 0);
  const mr = median(runs);
  tiles.push({
    label: "AI 出稿用时",
    value: mr !== undefined ? hours(mr) : "—",
    sub: runs.length ? `中位数 · ${runs.length} 次出稿（含排队等出稿助手领取）` : "还没有出完的稿子",
    tip: "出稿任务排队到结果回来。出稿助手每 10 分钟领一次，排队时间也算在里面",
  });

  const reqs = Object.values(s.requests).filter((r) => keep(r.req.work_item_id ?? "") && r.sent_at);
  const answered = reqs
    .filter((r) => r.answered_at && (ts(r.answered_at) ?? 0) >= from)
    .map((r) => (ts(r.answered_at) ?? 0) - (ts(r.sent_at) ?? 0))
    .filter((x) => x >= 0);
  const waiting = reqs.filter((r) => r.status === "sent_to_pm").map((r) => now - (ts(r.sent_at) ?? now));
  const longest = waiting.length ? Math.max(...waiting) : 0;
  const ma = median(answered);
  tiles.push({
    label: "产品回复 P0",
    value: ma !== undefined ? days(ma) : "—",
    sub: [answered.length ? `中位数 · ${answered.length} 次答复` : "还没有答复", waiting.length ? `现在 ${waiting.length} 条在等，最久 ${days(longest)}` : "现在没有在等的"].join("；"),
    tip: "从机器人私信产品，到产品在表单里提交答复。等超过 2 天标黄",
    warn: longest > 2 * DAY,
  });

  const events = readEvents().filter((e) => (ts(e.at) ?? 0) >= from && keep(String(e.work_item_id ?? "")));
  const rc = events.filter((e) => e.type === "review_check_failed").length;
  const dc = events.filter((e) => e.type === "draft_check_failed").length;
  tiles.push({
    label: "质检拦下",
    value: String(rc + dc),
    sub: `预审 ${rc} 次 · 出稿 ${dc} 次，都已自动退回重做`,
    tip: "私信你之前被机器质检拦下、自动退回重做的次数。持续偏高说明预审规则或出稿助手哪里该改",
  });

  // 本周（周一 00:00 北京时间起）
  const bj = new Date(now + 8 * 3600_000);
  const monday = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate() - ((bj.getUTCDay() + 6) % 7)) - 8 * 3600_000;
  const inWeek = (x?: string) => (ts(x) ?? 0) >= monday;
  const week = [
    { label: "预审", n: Object.values(s.reviews ?? {}).filter((e) => keep(e.review.work_item_id) && inWeek(e.review.reviewed_at)).length },
    { label: "发给产品", n: reqs.filter((r) => inWeek(r.sent_at)).length },
    { label: "产品答复", n: reqs.filter((r) => inWeek(r.answered_at)).length },
    { label: "出稿", n: Object.values(drafts).filter((d) => real(d) && inWeek(d.result?.finished_at) && d.result?.status === "ok").length },
    { label: "快审通过", n: Object.values(drafts).filter((d) => real(d) && inWeek(d.approved_at)).length },
  ];

  const firsts = [
    ...Object.values(drafts).map((d) => ts(d.job.created_at)),
    ...Object.values(s.requests).map((r) => ts(r.sent_at)),
  ].filter((x): x is number => !!x);
  const since = firsts.length ? new Date(Math.min(...firsts) + 8 * 3600_000).toISOString().slice(5, 10).replace("-", "-") : undefined;
  const sample = chains.length + answered.length + runs.length;
  return {
    tiles,
    week,
    since,
    note: sample < 10 ? "数据还少，先看个大概；攒满几周后再看趋势。" : undefined,
  };
}

// ---- 预审准确度：从你和产品的纠正记录里算（corrections.ts） ----
export type Accuracy = {
  tiles: Tile[];
  /** 最近几周，每周一行 */
  weeks: { week: string; reviews: number; proposed: number; fp: number; rewritten: number; pages: number; missed: number }[];
  items: Correction[];
};

export function computeAccuracy(showTest = false, s: State = loadState()): Accuracy {
  const now = Date.now();
  const from = now - WINDOW_DAYS * DAY;
  const keep = (wid: string) => showTest || !isTest(wid);
  const all = (s.corrections ?? []).filter((c) => keep(c.work_item_id));
  const recent = all.filter((c) => (ts(c.at) ?? 0) >= from);
  const counted = recent.filter((c) => c.status !== "dismissed");
  const n = (k: CorrectionKind[]) => counted.filter((c) => k.includes(c.kind)).length;
  const reqs = Object.values(s.requests).filter((r) => r.origin === "review" && keep(r.req.work_item_id) && r.sent_at);
  const proposedIn = (a: number, b: number) =>
    reqs.filter((r) => (ts(r.sent_at) ?? 0) >= a && (ts(r.sent_at) ?? 0) < b).reduce((x, r) => x + (r.proposed ?? r.req.questions.length), 0);
  const proposed = proposedIn(from, Infinity);
  const fp = n(["p0_removed", "p0_not_needed"]);
  const tiles: Tile[] = [
    {
      label: "P0 采纳率",
      value: proposed ? `${Math.round(((proposed - Math.min(fp, proposed)) / proposed) * 100)}%` : "—",
      sub: proposed ? `发给产品的 ${proposed} 条 P0 里，你删掉 ${n(["p0_removed"])} 条、产品说已写或不用定 ${n(["p0_not_needed"])} 条` : "近 30 天还没发过产品",
      tip: "预审提的 P0 里，你没删、产品也没说「PRD 已写 / 不需要定」的比例。低说明预审爱多问",
    },
    {
      label: "P0 被改写",
      value: String(n(["p0_rewritten"])),
      sub: "发给产品前你大改过说法的条数（改错别字、标点不算）",
      tip: "问题本身该问，但预审的说法产品看不懂或问偏了",
    },
    {
      label: "分流判错",
      value: String(n(["page_upgraded", "no_design"])),
      sub: `「不介入」页你也要出 ${n(["page_upgraded"])} 次 · 整条不需要设计 ${n(["no_design"])} 次`,
      tip: "预审判轻了（不介入的页你要出）或判重了（整条需求其实不用设计）",
    },
    {
      label: "漏判",
      value: String(n(["missed"])),
      sub: "重出时你勾了「PRD 没说清、预审也没问出来」",
      tip: "预审该问没问、出稿后才暴露的问题。比误报更伤，优先复盘",
      warn: n(["missed"]) > 0,
    },
  ];

  // 最近 6 周，按周一分
  const bj = new Date(now + 8 * 3600_000);
  const monday = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate() - ((bj.getUTCDay() + 6) % 7)) - 8 * 3600_000;
  const weeks: Accuracy["weeks"] = [];
  for (let k = 0; k < 6; k++) {
    const a = monday - k * 7 * DAY, b = a + 7 * DAY;
    const inW = (c: Correction) => c.status !== "dismissed" && (ts(c.at) ?? 0) >= a && (ts(c.at) ?? 0) < b;
    const cs = all.filter(inW);
    const reviews = Object.values(s.reviews ?? {}).filter((e) => keep(e.review.work_item_id) && (ts(e.review.reviewed_at) ?? 0) >= a && (ts(e.review.reviewed_at) ?? 0) < b).length;
    const row = {
      week: new Date(a + 8 * 3600_000).toISOString().slice(5, 10),
      reviews,
      proposed: proposedIn(a, b),
      fp: cs.filter((c) => c.kind === "p0_removed" || c.kind === "p0_not_needed").length,
      rewritten: cs.filter((c) => c.kind === "p0_rewritten").length,
      pages: cs.filter((c) => c.kind === "page_upgraded" || c.kind === "no_design").length,
      missed: cs.filter((c) => c.kind === "missed").length,
    };
    if (k === 0 || row.reviews || row.proposed || cs.length) weeks.push(row);
  }

  const order = { new: 0, exam: 1, dismissed: 2 } as const;
  const items = recent.sort((x, y) => order[x.status] - order[y.status] || (ts(y.at) ?? 0) - (ts(x.at) ?? 0));
  return { tiles, weeks, items };
}

// ---- 设计目标：设计介入得够不够早、问题有没有赶在研发开工前定下来、多久能过稿 ----
/** 每条需求第一次预审的时间：reports/<需求>-<YYYYMMDD-HHmm>.md 里最早那份 */
function firstReviews(): Map<string, number> {
  const out = new Map<string, number>();
  const dir = join(BASE, "reports");
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    const m = f.match(/^(.+)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})\.md$/);
    if (!m) continue;
    const t = Date.parse(`${m[2]}-${m[3]}-${m[4]}T${m[5]}:${m[6]}:00+08:00`);
    if (!out.has(m[1]) || t < out.get(m[1])!) out.set(m[1], t);
  }
  return out;
}
/** YYYY-MM-DD 按北京时间当天开始 */
const dayStart = (d?: unknown) => (typeof d === "string" && /^\d{4}-\d{2}-\d{2}/.test(d) ? Date.parse(`${d.slice(0, 10)}T00:00:00+08:00`) : undefined);

export function computeTargets(showTest = false, s: State = loadState()): Tile[] {
  const now = Date.now();
  const keep = (wid: string) => showTest || !isTest(wid);
  const items = Object.entries(readShadow()?.items ?? {}).filter(([wid, it]) => keep(wid) && !it.no_design && !it.handed_off) as [string, Record<string, any>][];
  const first = firstReviews();
  const firstOf = (wid: string, it: Record<string, any>) => first.get(wid) ?? ts(it.reviewed_at);

  // 1) 预审比研发开工早几天
  const leads = items
    .map(([wid, it]) => ({ wid, dev: dayStart(it.schedule?.dev_start), f: firstOf(wid, it) }))
    .filter((x) => x.dev !== undefined && x.f !== undefined)
    .map((x) => (x.dev! - x.f!) / DAY);
  const late = leads.filter((x) => x < 0).length;
  const ml = median(leads);
  const tiles: Tile[] = [
    {
      label: "预审比研发开工早",
      value: ml !== undefined ? `${ml.toFixed(1)} 天` : "—",
      sub: leads.length ? `中位数 · ${leads.length} 条有开工日期的需求${late ? `，${late} 条研发开工后才进设计` : ""}` : "还没有带研发开工日期的需求",
      tip: "第一次预审到研发开工（Meegle 排期）之间有几天。越早，P0 越有时间定下来；负数说明设计介入晚了",
      warn: late > 0,
    },
  ];

  // 2) P0 赶在研发开工前定下来
  let inTime = 0, missed = 0, pending = 0;
  for (const [, it] of items) {
    const asked = (it.pm_p0_requested ?? []).length;
    const dev = dayStart(it.schedule?.dev_start);
    if (!asked || dev === undefined) continue;
    const ans = ts(it.pm_answered_at);
    if (ans !== undefined) ans <= dev + DAY ? inTime++ : missed++;
    else dev + DAY < now ? missed++ : pending++;
  }
  const done = inTime + missed;
  tiles.push({
    label: "P0 赶在开工前定下",
    value: done ? `${Math.round((inTime / done) * 100)}%` : "—",
    sub: done || pending ? `${inTime} 条赶上 · ${missed} 条没赶上 · ${pending} 条还在等，开工日没到` : "还没有问过产品、带开工日期的需求",
    tip: "问过产品 P0 的需求里，产品在研发开工当天或之前答复的比例。没赶上的，研发是带着没定的问题开工的",
    warn: missed > 0,
  });

  // 3) 进入设计到过稿通过
  const passed = new Map<string, number>();
  for (const d of Object.values(s.drafts ?? {})) {
    const t = ts(d.passed_at);
    if (t !== undefined && (!passed.has(d.job.work_item_id) || t < passed.get(d.job.work_item_id)!)) passed.set(d.job.work_item_id, t);
  }
  const cycle = items
    .map(([wid, it]) => ({ f: firstOf(wid, it), p: passed.get(wid) }))
    .filter((x) => x.f !== undefined && x.p !== undefined && x.p! > x.f!)
    .map((x) => x.p! - x.f!);
  const mc = median(cycle);
  tiles.push({
    label: "进入设计到过稿",
    value: mc !== undefined ? days(mc) : "—",
    sub: cycle.length ? `中位数 · ${cycle.length} 条已过稿` : "还没有过稿通过的需求",
    tip: "第一次预审到过稿通过（看板点的，或 Meegle「UI/UX 设计」节点走完），整条设计周期",
  });
  return tiles;
}

function readEvents(): { at?: string; type?: string; work_item_id?: string }[] {
  const f = join(BASE, "events.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
}

if (import.meta.main) console.log(JSON.stringify(computeMetrics(process.argv.includes("--test")), null, 1));
