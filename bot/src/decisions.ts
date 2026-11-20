// 影子决策：要你拍板的地方，agent 先给一个建议，你照常决定，记下两边一不一致。
// 某类决定一致率够高、样本够多，就可以考虑交给 agent 自己定（事后汇报）。只记，不改任何行为。
// 记在 bot-state.json 的 decisions 里。
import { similar } from "./corrections";
import { isTest } from "./store";
import type { Decision, DecisionKind, Question, State } from "./types";

export const DECISION_LABEL: Record<DecisionKind, string> = {
  draft_review: "快审：通过还是重出",
  page_pick: "出稿：出哪些页",
  send_pm: "发给产品：P0 原样发还是删改",
};
const DECISION_TIP: Record<DecisionKind, string> = {
  draft_review: "出稿助手出完稿先自评「我会点快审通过 / 重出」，和你实际点的比",
  page_pick: "预审默认勾的页面（能出的都出、不介入页不出），和你在弹框里实际勾的比",
  send_pm: "预审提的 P0 原样发出算一致；你删掉或大改说法算不一致",
};
/** 交给 agent 之前，至少要这么多次、一致率至少这么高 */
export const READY_N = 20;
export const READY_RATE = 0.9;

export function recordDecision(s: State, d: Omit<Decision, "at">) {
  if (isTest(d.work_item_id)) return;
  (s.decisions ??= []).push({ ...d, at: new Date().toISOString() });
}

/** 出稿弹框：默认勾选 vs 实际勾选（看集合，顺序不管） */
export function recordPagePick(s: State, meta: { work_item_id: string; req_name: string }, suggested: number[], picked: number[], names: string[]) {
  const a = new Set(suggested), b = new Set(picked);
  const agree = a.size === b.size && [...a].every((i) => b.has(i));
  const fmt = (xs: Set<number>) => [...xs].sort((x, y) => x - y).map((i) => names[i] ?? `#${i}`).join("、") || "（不出）";
  recordDecision(s, { ...meta, kind: "page_pick", agent: fmt(a), human: fmt(b), agree });
}

/** 发给产品：预审的 P0 一条没删、说法没大改，算一致 */
export function recordSendPm(s: State, meta: { work_item_id: string; req_name: string }, before: Question[], after: Question[]) {
  const changed = before.filter((q) => {
    const a = after.find((x) => x.short === q.short);
    return !a || similar(q.question, a.question) < 0.8;
  });
  recordDecision(s, {
    ...meta,
    kind: "send_pm",
    agent: `原样发 ${before.length} 条`,
    human: changed.length ? `删改了 ${changed.length} 条：${changed.map((q) => q.short).join("、")}` : `原样发 ${after.length} 条`,
    agree: !changed.length,
  });
}

export type DelegationRow = { kind: DecisionKind; label: string; tip: string; n: number; agree: number; status: "ready" | "watch" | "far"; hint: string };

/** 每类决定的一致率，和离「可以交给 agent」还差多少 */
export function computeDelegation(showTest = false, s: State): DelegationRow[] {
  const all = (s.decisions ?? []).filter((d) => showTest || !isTest(d.work_item_id));
  return (Object.keys(DECISION_LABEL) as DecisionKind[]).map((kind) => {
    const xs = all.filter((d) => d.kind === kind).slice(-READY_N * 2);
    const n = xs.length;
    const agree = xs.filter((d) => d.agree).length;
    const rate = n ? agree / n : 0;
    const status: DelegationRow["status"] = n >= READY_N && rate >= READY_RATE ? "ready" : n >= 5 && rate < 0.6 ? "far" : "watch";
    const hint =
      status === "ready"
        ? kind === "send_pm"
          ? "预审写的 P0 基本不用你改了；发不发仍由你确认"
          : "可以试着交给 agent 自己定，事后汇报"
        : status === "far"
          ? "差得远，先看不一致的那几次是哪里判断不同"
          : n < READY_N
            ? `再攒 ${READY_N - n} 次`
            : `一致率要到 ${Math.round(READY_RATE * 100)}%`;
    // send_pm 达标也不会把「发给产品」交出去，只说明预审的问题写得够好
    return { kind, label: DECISION_LABEL[kind], tip: DECISION_TIP[kind], n, agree, status, hint };
  });
}
