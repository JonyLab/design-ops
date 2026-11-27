// 注意力预算：流水线提速后，发给人的消息按「打断 / 汇总 / 不发」分档，汇总按人合并，所有发出都记账。
// 这里只放规则和记账；真正发 Slack、重画卡片在 index.ts。
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BASE, isTest } from "./store";
import type { DigestItem, State } from "./types";

export type Tier = "now" | "digest" | "quiet";

/** 汇总时段（北京时间，工作日）：给你的、给产品的错开半小时 */
export const DESIGNER_SLOTS = ["10:00", "16:00"];
export const PM_SLOTS = ["10:30", "16:30"];
/** 发给产品后几个工作日不回，就按建议答案处理 */
export const ANSWER_WORKDAYS = 3;

const LOG = join(BASE, "notify.jsonl");

/** 这条需求急不急：预审判 🔴（已过截止、研发已开工赶不上等） */
export const urgent = (s: State, wid?: string) => !!wid && s.reviews?.[wid]?.review.light === "🔴";

/**
 * 给你的消息归哪一档。
 * now：急的需求（🔴）的预审结果、产品答复、出稿完成；测试数据；NOTIFY_MODE=now 时全部马上发
 * quiet：过程通知（出稿已排队、Meegle 写好了）——看板上能看到，不推
 * digest：其余，进 10:00 / 16:00 汇总
 */
export function tierFor(s: State, kind: DigestItem["kind"] | "draft_status" | "meegle_ok", wid?: string): Tier {
  if (process.env.NOTIFY_MODE === "now" || (wid && isTest(wid))) return kind === "draft_status" || kind === "meegle_ok" ? "quiet" : "now";
  if (kind === "draft_status" || kind === "meegle_ok") return "quiet";
  if ((kind === "review" || kind === "answer" || kind === "draft_result") && urgent(s, wid)) return "now";
  return "digest";
}

/** 每次真的发出一条（或一组）消息都记一笔，算「注意力」指标用 */
export function logNotify(e: { to: string; role: "designer" | "pm"; tier: "now" | "digest"; kind: string; wid?: string; n?: number }) {
  appendFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`);
}
export function readNotify(): { at: string; to: string; role: "designer" | "pm"; tier: "now" | "digest"; kind: string; wid?: string; n?: number }[] {
  if (!existsSync(LOG)) return [];
  return readFileSync(LOG, "utf8")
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

// ---- 北京时间的日期、时段、工作日 ----
const bj = (t = Date.now()) => new Date(t + 8 * 3600_000);
export const bjDate = (t = Date.now()) => bj(t).toISOString().slice(0, 10);
const bjHm = (t = Date.now()) => bj(t).toISOString().slice(11, 16);
const isWeekend = (ymd: string) => [0, 6].includes(new Date(`${ymd}T00:00:00Z`).getUTCDay());

/** 现在该发的汇总时段（还没发过的、已经到点的最近一个）；不该发返回 undefined */
export function dueSlot(s: State, who: "designer" | "pm", slots: string[]): string | undefined {
  const d = bjDate();
  if (isWeekend(d)) return undefined;
  const hm = bjHm();
  const passed = slots.filter((x) => x <= hm);
  if (!passed.length) return undefined;
  const slot = `${d} ${passed[passed.length - 1]}`;
  const last = (s.digest_slots ??= {})[who];
  // 第一次跑（刚上线）只记下当前时段，不补发：免得下午部署时冒出一条「上午汇总」
  if (last === undefined) {
    s.digest_slots[who] = slot;
    return undefined;
  }
  return last === slot ? undefined : slot;
}
export const markSlot = (s: State, who: "designer" | "pm", slot: string) => ((s.digest_slots ??= {})[who] = slot);

/** 从今天起往后数 n 个工作日（不含今天），返回 YYYY-MM-DD */
export function addWorkdays(n: number, from = bjDate()): string {
  let d = new Date(`${from}T00:00:00Z`);
  for (let k = 0; k < n; ) {
    d = new Date(d.getTime() + 86_400_000);
    if (![0, 6].includes(d.getUTCDay())) k++;
  }
  return d.toISOString().slice(0, 10);
}
export const md = (ymd: string) => `${Number(ymd.slice(5, 7))} 月 ${Number(ymd.slice(8, 10))} 日`;

/** 下一个汇总时段，给「已排进汇总，几点发出」用 */
export function nextSlot(slots: string[]): string {
  const d = bjDate(), hm = bjHm();
  if (!isWeekend(d)) {
    const next = slots.find((x) => x > hm);
    if (next) return `今天 ${next}`;
  }
  let t = Date.now();
  do t += 86_400_000;
  while (isWeekend(bjDate(t)));
  return `${bjDate(t) === addWorkdays(1) ? "下个工作日" : md(bjDate(t))} ${slots[0]}`;
}
