// 预审纠正记录：你和产品对预审结论的每一次纠正都记一条，用来算预审准确度、每周复盘、把错题做成考题。
// 只记，不改预审结果本身。记在 bot-state.json 的 corrections 里。
import { isTest } from "./store";
import type { Correction, CorrectionKind, Question, State } from "./types";

export const KIND_LABEL: Record<CorrectionKind, string> = {
  p0_removed: "P0 被你删掉",
  p0_rewritten: "P0 被你改写",
  p0_not_needed: "产品说 PRD 已写 / 不需要定",
  page_upgraded: "「不介入」页你也要出",
  no_design: "整条需求不需要设计",
  missed: "预审漏掉的问题",
};
/** 算误报：预审多判了的 */
export const FALSE_POSITIVE: CorrectionKind[] = ["p0_removed", "p0_not_needed", "no_design"];

export function addCorrection(s: State, c: Omit<Correction, "id" | "at" | "status">) {
  if (isTest(c.work_item_id)) return;
  const list = (s.corrections ??= []);
  const at = new Date().toISOString();
  list.push({ ...c, id: `${c.work_item_id}-${c.kind}-${Date.now().toString(36)}${list.length}`, at, status: "new" });
}

/** 两段文字像不像：字的二元组重合度（Dice），1 是完全一样。改个错别字、标点不算改写 */
export function similar(a: string, b: string): number {
  const grams = (s: string) => {
    const t = s.replace(/\s+/g, "");
    const m = new Map<string, number>();
    for (let i = 0; i < t.length - 1; i++) m.set(t.slice(i, i + 2), (m.get(t.slice(i, i + 2)) ?? 0) + 1);
    return m;
  };
  const x = grams(a), y = grams(b);
  let both = 0, total = 0;
  for (const [g, n] of x) both += Math.min(n, y.get(g) ?? 0);
  for (const n of x.values()) total += n;
  for (const n of y.values()) total += n;
  return total ? (2 * both) / total : a === b ? 1 : 0;
}

/** 发给产品前的弹框：原来的 P0 问题 vs 你最后发出去的 */
export function recordP0Edits(s: State, meta: { work_item_id: string; req_name: string; review_id?: string }, before: Question[], after: Question[]) {
  for (const q of before) {
    const a = after.find((x) => x.short === q.short);
    if (!a) addCorrection(s, { ...meta, kind: "p0_removed", short: q.short, before: q.question });
    else if (similar(q.question, a.question) < 0.8) addCorrection(s, { ...meta, kind: "p0_rewritten", short: q.short, before: q.question, after: a.question });
  }
}
