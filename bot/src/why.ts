// 查一条需求的来龙去脉：现在卡在哪、等谁、定时任务还会不会再看它，以及从进设计节点到现在的每一步。
// 决策（定过什么）取自 timeline.ts；这里补上流水线本身的经过：进节点、每次预审、PRD 小改、私信、出稿任务、写 Meegle。
// 只读，不改任何文件。
// 命令行：bun src/why.ts <需求编号或名字片段> [--all]   默认只列最近 20 步
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ts } from "./metrics";
import { BASE, OUTBOX, RUN_LOCK, loadState, readShadow } from "./store";
import { timeline, type Who } from "./timeline";
import type { State } from "./types";

type Step = { at: string; who: Who | "定时任务" | "机器人"; what: string; decision: boolean };
export type Why = { wid: string; name: string; now: string; waiting_on: string; watch: string; steps: Step[] };

const DESIGN_NODES = ["Design Sync", "UI/UX Design"];
const DAY = 86400_000;

function readJsonl(file: string): Record<string, any>[] {
  const f = join(BASE, file);
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8")
    .split("\n")
    .flatMap((l) => {
      try {
        return l ? [JSON.parse(l)] : [];
      } catch {
        return [];
      }
    });
}
const list = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
/** reports/10001-20261125-1504.md → 2026-11-25 15:04 */
const fromStamp = (d: string, t: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)} ${t.slice(0, 2)}:${t.slice(2, 4)}`;
const ago = (at?: string) => {
  const t = ts(at);
  if (t === undefined) return "";
  const ms = Date.now() - t;
  return ms < DAY ? `${Math.max(1, Math.round(ms / 3600_000))} 小时` : `${(ms / DAY).toFixed(1)} 天`;
};

/** 编号直接用；否则按名字片段在 state.json 和机器人记录里找 */
export function resolve(q: string, s: State = loadState()): { wid: string; name: string }[] {
  const names = new Map<string, string>();
  for (const [wid, it] of Object.entries(readShadow()?.items ?? {})) names.set(wid, String(it.name ?? ""));
  for (const r of Object.values(s.reviews ?? {})) names.set(r.review.work_item_id, r.review.req_name);
  for (const d of Object.values(s.drafts ?? {})) if (!names.get(d.job.work_item_id)) names.set(d.job.work_item_id, d.job.req_name);
  if (names.has(q)) return [{ wid: q, name: names.get(q)! }];
  const k = q.toLowerCase();
  return [...names].filter(([wid, n]) => !wid.startsWith("test-") && n.toLowerCase().includes(k)).map(([wid, name]) => ({ wid, name }));
}

export function why(wid: string, s: State = loadState()): Why {
  const it = (readShadow()?.items[wid] ?? {}) as Record<string, any>;
  const rv = s.reviews?.[wid]?.review;
  const name = String(it.name ?? rv?.req_name ?? Object.values(s.drafts ?? {}).find((d) => d.job.work_item_id === wid)?.job.req_name ?? wid);
  const steps: Step[] = [];
  const add = (at: string | undefined, who: Step["who"], what: string, decision = false) => at && steps.push({ at, who, what, decision });

  // 决策：沿用时间线
  for (const e of timeline(wid, s)) add(e.at, e.who, e.name ? `${e.what}（${e.name}）` : e.what, e.decision);

  // Meegle 节点
  for (const n of (it.meegle_nodes ?? []) as { name: string; since: string }[]) add(n.since, "Meegle", `进入「${n.name}」节点`);

  // 每次预审（报告文件名带时间）；最后一次能对上 PRD revision
  const reports = list(join(BASE, "reports"))
    .map((f) => f.match(new RegExp(`^${wid}-(\\d{8})-(\\d{4})\\.md$`)))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => fromStamp(m[1], m[2]))
    .sort();
  // state.json 的 revision_id 在 PRD 小改时也会往前走，最后一次预审依据的版本要从小改记录往回推
  const events = readJsonl("events.jsonl").filter((x) => x.work_item_id === wid);
  const laterMinor = events.find((e) => e.type === "prd_minor_change" && (ts(e.at) ?? 0) > (ts(reports.at(-1)) ?? Infinity));
  const reviewedRev = laterMinor?.from ?? it.revision_id;
  reports.forEach((at, i) => add(at, "定时任务", `第 ${i + 1} 次预审${i === reports.length - 1 && reviewedRev ? `，依据 PRD r${reviewedRev}` : ""}`));

  // PRD 改了但判定不影响设计，没重审
  for (const e of events) {
    if (e.type === "prd_minor_change") add(e.at, "定时任务", `PRD r${e.from}→r${e.to} 小改，判定不影响设计，没重审：${e.reason ?? ""}`);
    if (e.type === "unpostponed") add(e.at, "你", "恢复到本迭代", true);
    // timeline 只在有预审记录时才写得出「不需要设计」的时间，这里用事件补上
    if (e.type === "no_design" && !steps.some((x) => x.what === "标记不需要设计")) add(e.at, "你", "标记不需要设计", true);
  }

  // 私信（notify.jsonl 只记了 11-20 以后的）
  const KIND: Record<string, string> = { review: "预审结果", pm_request: "P0 问题", draft_done: "出稿完成", draft_status: "出稿进度", answered: "产品答复" };
  for (const n of readJsonl("notify.jsonl").filter((x) => x.wid === wid))
    add(n.at, "机器人", `私信${n.role === "pm" ? `产品 ${n.to}` : "你"}：${KIND[n.kind] ?? n.kind}${n.tier === "digest" ? "（排进汇总）" : ""}`);

  // 出稿任务的执行过程（决策部分 timeline 已有）
  for (const d of Object.values(s.drafts ?? {}).filter((x) => x.job.work_item_id === wid)) {
    const r = d.result;
    if (d.status === "cancelled") add(d.job.created_at, "你", "取消了一次出稿");
    else if (r?.status === "error") add(r.finished_at ?? d.job.created_at, "设计助手", `出稿失败：${r.error ?? "没写原因"}`);
    else if (r?.finished_at) add(r.finished_at, "设计助手", `出稿完成${r.pages?.length ? ` ${r.pages.length} 页` : ""}${d.qc_problems?.length ? `，质检问题：${d.qc_problems.join("；")}` : ""}`);
  }

  // 写 Meegle：排期、转交
  const sw = s.sched_writes?.[wid];
  if (sw) add(sw.at, "你", `排期 ${sw.start}～${sw.end}${{ queued: "，等写进 Meegle", done: "，已写进 Meegle", failed: "，写 Meegle 失败", local: "，只记在看板" }[sw.meegle]}`, true);
  const ho = s.handoffs?.[wid];
  if (ho?.meegle === "failed") add(ho.at, "机器人", `转交写 Meegle 失败：${ho.meegle_error ?? ""}`);

  // 同一时刻：先「定时任务 / Meegle」做了什么，再列它得出的结论
  const rank = (e: Step) => (e.who === "定时任务" || e.who === "Meegle" ? 0 : 1);
  const sorted = steps.sort((a, b) => (ts(a.at) ?? 0) - (ts(b.at) ?? 0) || rank(a) - rank(b));
  const st = status(wid, it, s, reports.at(-1), reviewedRev);
  const pp = s.postpones?.[wid];
  if (pp && st.waiting_on !== "没人") st.now += `（设计已往后排到 ${pp.to_iteration?.slice(5) ?? "下个"} 迭代，设计期 ${pp.start.slice(5)}～${pp.end.slice(5)}）`;
  return { wid, name, ...st, steps: sorted };
}

/** 现在卡在哪、等谁、定时任务还会不会再看它 */
function status(wid: string, it: Record<string, any>, s: State, lastReview?: string, reviewedRev?: string) {
  const nodes = ((it.meegle_nodes ?? []) as { name: string }[]).map((n) => n.name);
  const inDesign = nodes.some((n) => DESIGN_NODES.includes(n));
  const locked = existsSync(RUN_LOCK) && Date.now() - statSync(RUN_LOCK).mtimeMs < 40 * 60_000;
  const queuedPatch = (s.pending_patches ?? []).filter((p) => p.work_item_id === wid);

  let watch: string;
  if (it.force_review || queuedPatch.some((p) => p.patch.force_review)) watch = "已要求重新预审，下次定时运行（工作日每 30 分钟）会重跑";
  else if (it.no_design) watch = "标记了不需要设计，定时任务跳过它";
  else if (it.handed_off || s.handoffs?.[wid]) watch = "已转给别的设计，定时任务跳过它";
  else if (!it.meegle_nodes) watch = "定时任务还没记过它的 Meegle 节点";
  else if (!inDesign) watch = `已不在 Design Sync / UI/UX 设计节点（现在：${nodes.join("、") || "无"}），定时任务不再看它；要重审点「重新预审」`;
  else if (!lastReview) watch = "在设计节点里但还没预审过：多半是 PRD Delivery 没填需求文档地址";
  else watch = `在盯着：PRD 改了就判断要不要重审（上次预审 ${lastReview.slice(5)}${reviewedRev ? `，依据 r${reviewedRev}` : ""}${it.revision_id && it.revision_id !== reviewedRev ? `；现在 r${it.revision_id}，之后的改动判定不影响设计` : ""}）`;
  if (locked) watch += "；定时任务正在跑";
  if (queuedPatch.length) watch += `；有 ${queuedPatch.length} 处修改等定时任务跑完再写进去`;

  const handoff = s.handoffs?.[wid];
  if (handoff) return { now: `已转给 ${handoff.to_name}`, waiting_on: handoff.to_name, watch };
  if (it.no_design) return { now: "标记了不需要设计", waiting_on: "没人", watch };

  const err = Object.values(s.errors ?? {}).find((e) => !e.done && e.id.includes(wid));
  if (err) return { now: `出错了：${err.text}`, waiting_on: "你（点重试）", watch };
  if (list(OUTBOX).some((f) => f.startsWith(`review-${wid}-`))) return { now: "新的预审结果已写好，等机器人发出", waiting_on: "机器人（几秒内）", watch };

  const drafts = Object.values(s.drafts ?? {})
    .filter((d) => d.job.work_item_id === wid && d.status !== "cancelled")
    .sort((a, b) => (ts(b.job.created_at) ?? 0) - (ts(a.job.created_at) ?? 0));
  const d = drafts[0];
  const reqs = Object.values(s.requests)
    .filter((r) => r.req.work_item_id === wid && r.status !== "superseded")
    .sort((a, b) => (ts(b.queued_at ?? b.sent_at) ?? 0) - (ts(a.queued_at ?? a.sent_at) ?? 0));
  const r = reqs[0];

  // 产品那边还没答，优先说
  if (r?.status === "sent_to_pm") {
    const n = r.req.questions.length;
    if (!r.pm_msg) return { now: `${n} 个问题排在给 ${r.req.pm_name} 的汇总里，还没发出`, waiting_on: "机器人（下一个汇总时段）", watch };
    return { now: `等 ${r.req.pm_name} 答 ${n} 个问题，已等 ${ago(r.sent_at)}${r.due ? `；${r.due.slice(5)} 还不回就按建议答案` : ""}`, waiting_on: `产品 ${r.req.pm_name}`, watch };
  }
  if (d) {
    const labels: Partial<Record<typeof d.status, string[]>> = {
      queued: ["出稿任务排队中，等出稿助手领（每 10 分钟）", "出稿助手"],
      running: [`出稿助手在出，已 ${ago(d.job.created_at)}`, "出稿助手"],
      failed: [`出稿失败：${d.result?.error ?? "没写原因"}`, "你（重出或重试）"],
      done: ["稿子出完了，等你快审", "你"],
      redone: ["稿子出完了，等你快审", "你"],
      approved: d.passed_at ? ["过稿通过，设计完成", "没人"] : [`快审通过，台账「${d.stage ?? "待过稿"}」，等三方过稿`, "三方过稿"],
    };
    const label = labels[d.status];
    if (label) return { now: label[0], waiting_on: label[1], watch };
  }
  if (r?.status === "awaiting_designer") return { now: `预审有 ${r.req.questions.length} 条 P0，等你决定发不发给产品`, waiting_on: "你", watch };
  if (r?.status === "answered") return { now: "产品答完了，可以按答复出稿", waiting_on: "你", watch };
  if (!s.reviews?.[wid] && !lastReview) return { now: "还没预审", waiting_on: "定时任务", watch };
  const p0 = (it.p0 ?? s.reviews?.[wid]?.review.p0 ?? []) as unknown[];
  return { now: p0.length ? `预审有 ${p0.length} 条 P0，还没发给产品` : "预审完了，没有 P0，可以出稿", waiting_on: "你", watch };
}

const hhmm = (at: string) => {
  const t = ts(at);
  return t === undefined ? at.padEnd(11) : new Date(t + 8 * 3600_000).toISOString().slice(5, 16).replace("T", " ");
};
export function format(w: Why, all = false): string {
  const shown = all ? w.steps : w.steps.slice(-20);
  const lines = [
    `${w.name}  #${w.wid}`,
    `现在：${w.now}`,
    `等谁：${w.waiting_on}`,
    `定时任务：${w.watch}`,
    "",
    `经过（● 是定下来的事${shown.length < w.steps.length ? `；只列最近 ${shown.length} 步，共 ${w.steps.length} 步，加 --all 看全部` : ""}）`,
    ...shown.map((e) => `${hhmm(e.at)}  ${e.decision ? "●" : "·"} ${e.who.padEnd(4, "　")} ${e.what.length > 110 ? `${e.what.slice(0, 109)}…` : e.what}`),
  ];
  return lines.join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const q = args.find((a) => !a.startsWith("--"));
  if (!q) {
    console.error("用法：bun src/why.ts <需求编号或名字片段> [--all] [--json]");
    process.exit(2);
  }
  const hits = resolve(q);
  if (!hits.length) {
    console.error(`没找到「${q}」：state.json 和机器人记录里都没有这条需求`);
    process.exit(1);
  }
  if (hits.length > 1) {
    console.error(`「${q}」对上了 ${hits.length} 条，换个更具体的词或直接用编号：`);
    for (const h of hits) console.error(`  ${h.wid}  ${h.name}`);
    process.exit(1);
  }
  const w = why(hits[0].wid);
  console.log(args.includes("--json") ? JSON.stringify(w, null, 1) : format(w, args.includes("--all")));
}
