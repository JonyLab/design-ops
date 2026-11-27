// 需求时间线（决策记录）：一条需求上定过什么、谁定的、从哪来的。
// 设计 agent 答疑、生成交接包、看板详情页都从这里取，不另外存一份：每条都是从现有记录里推出来的。
// 命令行：bun src/timeline.ts <需求编号>   输出 JSON
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { KIND_LABEL } from "./corrections";
import { readQa } from "./design-agent";
import { ts } from "./metrics";
import { BASE, loadState, readShadow } from "./store";
import type { State } from "./types";

export type Who = "你" | "产品" | "设计助手" | "Meegle" | "其他";
export type Entry = {
  at: string;
  /** 谁定的 / 谁做的 */
  who: Who;
  /** 具体是谁，例如产品的名字 */
  name?: string;
  /** 定了什么，一句话 */
  what: string;
  /** 是结论（后面的人要照着做的）还是过程 */
  decision: boolean;
  /** 从哪来：Slack 表单、看板、预审报告、到期默认… */
  source: string;
};

export function timeline(wid: string, s: State = loadState()): Entry[] {
  const out: Entry[] = [];
  const add = (at: string | undefined, e: Omit<Entry, "at">) => at && out.push({ at, ...e });
  const rv = s.reviews?.[wid]?.review;
  const it = (readShadow()?.items[wid] ?? {}) as Record<string, any>;

  if (rv) {
    const cells = rv.pages.map((p) => `${p.name}（${p.cell.replace(/^设计/, "")}）`).join("、");
    add(rv.reviewed_at, { who: "设计助手", what: `预审：${rv.prd_type}；页面分流 ${cells || "无"}`, decision: true, source: "预审报告" });
    if (rv.p0.length) add(rv.reviewed_at, { who: "设计助手", what: `要产品先定 ${rv.p0.length} 条 P0：${rv.p0.map((p) => p.short).join("、")}`, decision: false, source: "预审报告" });
  }

  for (const e of Object.values(s.requests).filter((r) => r.req.work_item_id === wid)) {
    const pm = e.req.pm_name;
    if (e.status === "declined") add(e.req.id.slice(-12), { who: "你", what: "这次不发给产品", decision: true, source: "Slack" });
    add(e.queued_at ?? e.sent_at, {
      who: "你",
      what: `${e.origin === "followup" ? "追问" : "确认发给产品"} ${e.req.questions.length} 个问题：${e.req.questions.map((q) => q.short).join("、")}`,
      decision: false,
      source: e.origin === "followup" ? "Slack 追问" : "Slack / 看板预览",
    });
    for (const a of e.answers ?? []) {
      const ans = [a.choice, a.note].filter(Boolean).join("；");
      if (!ans) continue;
      add(e.answered_at, {
        who: a.by_default ? "设计助手" : "产品",
        name: a.by_default ? undefined : pm,
        what: a.na ? `「${a.short}」：产品说 PRD 已写 / 不需要定${a.note ? `（${a.note}）` : ""}` : `「${a.short}」定为：${ans}`,
        decision: true,
        source: a.by_default ? `${pm} 到期没回，按建议答案` : "产品答复表单",
      });
    }
  }

  for (const d of Object.values(s.drafts ?? {}).filter((x) => x.job.work_item_id === wid && x.status !== "cancelled")) {
    const j = d.job;
    if (j.qc_fix) add(j.created_at, { who: "设计助手", what: `出稿质检没过，自动补出：${j.qc_fix.join("；")}`, decision: false, source: "出稿质检" });
    else if (j.redo_of && j.feedback && j.attempt === 1) add(j.created_at, { who: "你", what: `重出：${j.feedback}`, decision: true, source: "快审" });
    else if (!j.redo_of && j.pages.length)
      add(j.created_at, { who: "你", what: `出稿 ${j.pages.length} 页：${j.pages.map((p) => p.name + (p.variants > 1 ? `（${p.variants} 版对比）` : "")).join("、")}${j.note ? `；补充：${j.note}` : ""}`, decision: true, source: "开始出稿" });
    if (d.approved_at) add(d.approved_at, { who: "你", what: `快审通过${d.stage === "已完成" ? "，直接标记已完成" : "，等三方过稿"}`, decision: true, source: "快审" });
    if (d.passed_at) add(d.passed_at, { who: d.passed_by === "meegle" ? "Meegle" : "你", what: "过稿通过", decision: true, source: d.passed_by === "meegle" ? "Meegle「UI/UX 设计」节点走完" : "看板" });
  }

  if (it.no_design) add(it.no_design_at ?? rv?.reviewed_at, { who: "你", what: "标记不需要设计", decision: true, source: "Slack / 看板" });
  const pp = s.postpones?.[wid];
  if (pp) add(pp.at, { who: "你", what: `往后排到 ${pp.to_iteration ?? "下个"} 迭代，设计期 ${pp.start}～${pp.end}${pp.reason ? `（${pp.reason}）` : ""}`, decision: true, source: "看板" });
  const ho = s.handoffs?.[wid];
  if (ho) add(ho.at, { who: "你", what: `转给 ${ho.to_name}`, decision: true, source: "看板" });
  for (const c of (s.corrections ?? []).filter((x) => x.work_item_id === wid && x.status !== "dismissed"))
    add(c.at, { who: c.kind === "p0_not_needed" ? "产品" : "你", what: `纠正预审：${KIND_LABEL[c.kind]}${c.short ? `「${c.short}」` : ""}`, decision: false, source: "纠正记录" });
  const TIER = { answer: "自己答了", answer_report: "先答了，待你看", ask_back: "先反问了", escalate: "转人定" } as const;
  for (const q of readQa().filter((x) => x.wid === wid))
    add(q.at, { who: "设计助手", what: `${q.asker} 问「${q.question}」→ ${TIER[q.tier]}${q.answer ? `：${q.answer.slice(0, 80)}` : ""}`, decision: false, source: "设计 agent 答疑" });
  for (const e of readEvents().filter((x) => x.work_item_id === wid && x.type === "review_check_failed"))
    add(e.at, { who: "设计助手", what: `预审质检没过，退回重审`, decision: false, source: "预审质检" });

  return out.sort((a, b) => (ts(b.at) ?? 0) - (ts(a.at) ?? 0));
}

/** 只看结论：每个 P0 最后定成什么、出稿和快审结论，给答疑和交接包用 */
export const decisionsOf = (wid: string, s?: State) => timeline(wid, s).filter((e) => e.decision);

function readEvents(): { at?: string; type?: string; work_item_id?: string }[] {
  const f = join(BASE, "events.jsonl");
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

if (import.meta.main) {
  const wid = process.argv[2];
  if (!wid) {
    console.error("用法：bun src/timeline.ts <需求编号>");
    process.exit(2);
  }
  console.log(JSON.stringify(timeline(wid), null, 1));
}
