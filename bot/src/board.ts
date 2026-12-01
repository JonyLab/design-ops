// 本机看板：按「球在谁手里」列出每条需求，能直接操作。机器人启动时一起起，地址 http://localhost:4317
// 数据每次打开现读：定时任务的 state.json + 机器人的 bot-state.json + replies/。
// 操作和聊天里的按钮走同一套函数（index.ts 传进来），聊天里的消息会跟着变。
// 要填单子的操作（开始出稿勾页面、发给产品改问题）不在网页重做，按钮直接跳到聊天里那条消息。
// 页面文案按 Slack 写，输出时换成实际用的平台名（见 boardHtml）。
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { BOARD_ONLY, CHAT_NAME, PM_AS_ME } from "./chat/name";
import { BASE, REPLIES, TRACKER, isTest, loadState, meegleProjectUrl, meegleUrl, readShadow, trackerLabel } from "./store";
import { KIND_LABEL } from "./corrections";
import { computeAccuracy, computeAttention, computeMetrics, computeTargets, type Status, type Tile } from "./metrics";
import { computeDelegation, DECISION_LABEL, READY_N, READY_RATE } from "./decisions";
import { timeline } from "./timeline";
import { syncStatus } from "./sync";
import { CONSOLE_DS, needsPublish, startPrompt } from "./ds-backlog";
import type { DraftEntry, MsgRef, Postpone, ProjectInfo, ReqEntry, State } from "./types";
import { pageState } from "./ui";
import { splitSummary } from "./draft-todo";
import { readOverview, type Overview } from "./overview";

const PORT = Number(process.env.BOARD_PORT ?? 4317);
/** 每次机器人启动换一个；页面发现变了就整页重载，免得旧页面拿到新按钮却没有对应的脚本 */
const BUILD = String(Date.now());

export type BoardActions = {
  permalink(ref: MsgRef): Promise<string | undefined>;
  nudgePreview(wid: string): Promise<{ to: string; text: string }>;
  resendPreview(wid: string): Promise<{ to: string; text: string }>;
  sendPmPreview(wid: string): Promise<{ to: string; text: string }>;
  /** 只用看板时：记产品答复的模板（每个问题后面留「答：」） */
  answerTemplate?(wid: string): Promise<{ to: string; text: string; fromChat?: boolean }>;
  draftPlan(wid: string): Promise<{
    legacy: boolean;
    onlyUnlocked?: boolean;
    pages: { name: string; how: string; variants: number }[];
    blocked: string[];
    skip: string[];
    noDev: string[];
  }>;
  searchPeople(q: string): Promise<{ name: string; email: string; title: string }[]>;
  run(act: string, arg: string, text?: string): Promise<string>;
};

type Lane = "me" | "pm" | "ai" | "done" | "parked" | "later" | "handed";
type Tone = "accent" | "warn" | "danger" | "calm" | "ok" | "mute" | "run";
type Btn = {
  label: string;
  act?: string;
  arg?: string;
  href?: string;
  dialog?: "answer" | "nudge" | "redo" | "draft" | "resend" | "link" | "linkdone" | "postpone" | "sendpm" | "setsched" | "handoff" | "passreview" | "changes" | "sharereview";
  confirm?: string;
  primary?: boolean;
  disabled?: boolean;
  /** 鼠标悬停时的说明，不写就按操作类型取 TIPS */
  tip?: string;
  /** 弹框里带上的参考信息（例如「重出」显示这条需求最近几次意见） */
  note?: string;
  /** 进行中：按钮里显示转圈 */
  spin?: boolean;
};
type Card = {
  id: string;
  name: string;
  one?: string;
  prdType?: string;
  lane: Lane;
  status: string;
  tone: Tone;
  since?: Date;
  next?: string;
  hint?: string;
  p0: { short: string; answer?: string }[];
  pm?: string;
  links: { label: string; url: string }[];
  step: number; // 走到第几步，见 STEPS
  extra: string[];
  test: boolean;
  acts: Btn[];
  menu: Btn[];
  shots?: { job: string; n: number };
  summary?: string;
  /** 需求速览（预审报告里的），详情页给第一次看这条需求的人 */
  overview?: Overview;
  /** 方案判断：PRD 方案是不是解决问题的最好办法 */
  solution?: { verdict: string; problem?: string; why?: string; alternative?: string };
  /** 出稿结果里要你动手处理的事，卡片上单独一个标记 */
  todo?: string[];
  checks?: string[];
  sched?: Sched;
  /** running：AI 正在出（转圈 + 顶部光带）；queued：排队（呼吸点） */
  busy?: "running" | "queued";
  /** 小卡第二行：随状态变的一句话（等谁答什么、在出哪几页、AI 出了什么、失败原因） */
  desc?: string;
  /** 等超过 2 天 */
  late?: boolean;
  /** 最近进展，新的在前 */
  events: { at: Date; text: string }[];
  /** 页面分流：各格子几页 */
  cells?: Cells;
  /** 还需要设计投入的工作日（估算，往后排时用） */
  remaining?: number;
  drafted?: boolean;
  postpone?: Postpone;
  /** 排期冲突：和别的排期重叠的日子、排期里请假的天数、比截止晚几天 */
  conflict?: { overlaps: { name: string; days: string[] }[]; leave: number; late: number; deadlineLabel?: string };
  /** 出好的稿子，卡片上显示成附件 */
  attach?: { url?: string; pages: number; at?: Date; shots: number; job: string; where: string };
  /** Meegle 编号（手工加的需求从 state.json 的 meegle_id 来） */
  meegleId?: string;
  /** Meegle「关联项目」（刷新时同步进 state.json 的 meegle_project） */
  project?: { id: string; name: string };
  /** 你定的设计排期（卡片上设置，或建议排期填进 Meegle 的） */
  mySched?: NonNullable<State["sched_writes"]>[string];
  /** Meegle 当前进行中的节点（预审任务每次运行时记下） */
  nodes?: { name: string; since?: string }[];
  nodesAt?: string;
  /** 远期：设计离开工还远，PRD 再改不逐次重审，wake_on 那天自动重审（预审任务写在 state.json） */
  far?: { design_start: string; wake_on: string; prdChanged?: string };
};
const STEPS = ["预审", "问产品", "产品答复", "出稿", "快审", "过稿"];

// ---- 时间 ----
/** 兼容 "2026-11-16 11:08"、"2026/11/17 11:11:37"（北京时间）和 ISO */
function parseTime(s?: unknown): Date | undefined {
  if (typeof s !== "string" || !s) return;
  const d = s.includes("T") ? new Date(s) : new Date(`${s.replace(/\//g, "-").replace(" ", "T")}+08:00`);
  return Number.isNaN(d.getTime()) ? undefined : d;
}
function ago(d?: Date): string {
  if (!d) return "";
  const m = Math.max(0, (Date.now() - d.getTime()) / 60_000);
  if (m < 60) return m < 2 ? "刚刚" : `${Math.floor(m)} 分钟`;
  if (m < 60 * 24) return `${Math.floor(m / 60)} 小时`;
  return `${Math.floor(m / 60 / 24)} 天`;
}
const days = (d?: Date) => (d ? (Date.now() - d.getTime()) / 86_400_000 : 0);
const hm = (d: Date) => d.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

// ---- 读数据 ----
function readJson<T>(p: string): T | undefined {
  try {
    return JSON.parse(readFileSync(p, "utf8")) as T;
  } catch {
    return undefined;
  }
}
type ReplyFile = { request_id?: string; work_item_id: string; answered_at?: string; answers?: { short: string; choice?: string; note?: string }[] };
function readReplies(): ReplyFile[] {
  const out: ReplyFile[] = [];
  for (const dir of [REPLIES, join(REPLIES, "done")]) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) if (f.endsWith(".json")) {
      const r = readJson<ReplyFile>(join(dir, f));
      if (r?.work_item_id) out.push(r);
    }
  }
  return out;
}
type WeekRow = { id: string; one?: string };

// ---- 迭代和设计排期 ----
type Sched = { iteration?: string; start?: string; marks: { label: string; date: string }[]; my?: { start?: string; end?: string } };
const DATE = String.raw`(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})`;
const ymd = (m: RegExpMatchArray | null | undefined, k = 1) => (m ? `${m[k]}-${m[k + 1].padStart(2, "0")}-${m[k + 2].padStart(2, "0")}` : undefined);
/** 报告里的截止节点 → 看板上的短名 */
const MARKS: [string, RegExp][] = [
  ["P0 清零", /P0\s*清零|操作层说明/],
  ["出稿", /出稿完成|出稿(?!并|说明|范围|方式|链路)/],
  ["过稿", /三方过稿|过稿/],
  ["快速审", /设计快速审/],
  ["出稿并过检查", /出稿并(?:通过|过)?机器检查/],
];
const LABEL: Record<string, string> = { 出稿完成: "出稿", 三方过稿: "过稿", 设计快速审: "快速审", 出稿并过机器检查: "出稿并过检查" };
/** 优先用定时任务写进 state.json 的 schedule；旧条目没有就从最新报告的「排期」一节里读 */
function scheduleOf(it: Record<string, any>): Sched | undefined {
  const st = it.schedule as
    | { iteration?: string | null; dev_start?: string | null; deadlines?: { label: string; date: string | null }[]; my?: { start?: string; end?: string } | null }
    | undefined;
  if (st) {
    const marks: Sched["marks"] = [];
    for (const d of st.deadlines ?? []) {
      const label = LABEL[d.label] ?? d.label;
      if (d.date && !marks.some((m) => m.label === label)) marks.push({ label, date: d.date });
    }
    return { iteration: st.iteration ?? undefined, start: st.dev_start ?? undefined, marks, my: st.my ?? undefined };
  }
  if (typeof it.report !== "string") return;
  // 报告路径记的是 ~/Documents 下的符号链接，机器人在 launchd 里读不了，换成数据目录
  const f = join(BASE, "reports", basename(it.report));
  if (!existsSync(f)) return;
  const md = readFileSync(f, "utf8");
  const i = md.indexOf("## 排期");
  if (i < 0) return;
  const j = md.indexOf("\n## ", i + 5);
  const sec = md.slice(i, j < 0 ? undefined : j);
  const iteration = ymd(
    sec.match(new RegExp(String.raw`Planned iteration[^0-9\n]{0,8}` + DATE)) ??
      sec.match(new RegExp(String.raw`迭代\s*D\s*=\s*` + DATE)) ??
      sec.match(new RegExp(String.raw`\bD\s*=\s*` + DATE)) ??
      sec.match(new RegExp(String.raw`Planned iteration[^\n]{0,40}?` + DATE)),
  );
  const start = ymd(sec.match(new RegExp(String.raw`开工日\s*S[^0-9\n]{0,80}` + DATE)) ?? sec.match(new RegExp(String.raw`\bS\s*=\s*` + DATE)));
  const marks: Sched["marks"] = [];
  const lines = sec.split("\n");
  for (const [label, re] of MARKS)
    for (const line of lines) {
      const m = line.match(re);
      if (m?.index === undefined) continue;
      const d = line.slice(m.index + m[0].length, m.index + m[0].length + 40).match(new RegExp(DATE));
      if (d) {
        marks.push({ label, date: ymd(d)! });
        break;
      }
    }
  return { iteration, start, marks };
}
const todayYmd = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

// ---- 往后排：估设计工作量、排到哪个迭代 ----
type Cells = { deep: number; down: number; light: number; none: number; known: boolean; pages: { name: string; key: CellKey }[] };
type CellKey = "deep" | "down" | "light" | "none";
const CELL_WORDS: [CellKey, string, string][] = [
  ["deep", "深度介入", "深度介入"],
  ["down", "降级处理", "降级"],
  ["light", "轻介入", "轻介入"],
  ["none", "不介入", "不介入"],
];
/** 各格子几页：机器人预审结果里有就用，没有就读最新报告的「页面分流」表 */
function cellsOf(pages: { cell: string }[] | undefined, it: Record<string, any>): Cells {
  const c: Cells = { deep: 0, down: 0, light: 0, none: 0, known: false, pages: [] };
  const count = (cell: string, name = "") => {
    for (const [k, , w] of CELL_WORDS)
      if (cell.includes(w)) {
        c[k]++;
        c.known = true;
        if (name) c.pages.push({ name, key: k });
        return;
      }
  };
  if (pages?.length) { for (const p of pages) count(p.cell, (p as { name?: string }).name ?? ""); return c; }
  if (typeof it.report !== "string") return c;
  const f = join(BASE, "reports", basename(it.report));
  if (!existsSync(f)) return c;
  const text = readFileSync(f, "utf8");
  const i = text.indexOf("## 页面分流");
  if (i < 0) return c;
  const j = text.indexOf("\n## ", i + 5);
  for (const line of text.slice(i, j < 0 ? undefined : j).split("\n")) {
    if (!line.startsWith("|") || /^\|\s*-/.test(line) || line.includes("落在哪一格")) continue;
    const cols = line.split("|").map((x) => x.trim());
    const col = cols.find((x) => x.startsWith("设计") && CELL_WORDS.some(([, , w]) => x.includes(w)));
    // 第一列是页面名，去掉括号里的补充说明和 markdown 记号
    const name = (cols[1] ?? "").replace(/\*\*/g, "").replace(/[（(].*$/, "").trim();
    if (col) count(col, name);
  }
  return c;
}
/** 设计要投入几个工作日：还没出稿的按整套算，AI 已经出稿的只算挑方向、细化、过稿 */
const EFFORT = { full: { deep: 2, down: 0.5, light: 0.5 }, drafted: { deep: 1, down: 0.25, light: 0.25 } };
function effortOf(c: Cells, drafted: boolean): { days: number; text: string } {
  const w = drafted ? EFFORT.drafted : EFFORT.full;
  if (!c.known) return { days: drafted ? 1 : 2, text: `还没有页面分流，按 ${drafted ? 1 : 2} 天估` };
  const raw = c.deep * w.deep + c.down * w.down + c.light * w.light;
  const days = Math.max(drafted ? 0.5 : 1, Math.ceil(raw * 2) / 2);
  const parts = [c.deep && `深度介入 ${c.deep} 页 × ${w.deep} 天`, c.down && `降级 ${c.down} 页 × ${w.down}`, c.light && `轻介入 ${c.light} 页 × ${w.light}`, c.none && `不介入 ${c.none} 页不算`]
    .filter(Boolean).join("，");
  return { days, text: `${parts}${drafted ? "（AI 已出稿，只算挑方向、细化、过稿）" : ""}` };
}
const shiftDay = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const isWeekend = (ymd: string) => { const w = new Date(`${ymd}T00:00:00Z`).getUTCDay(); return w === 0 || w === 6; };
/** 请假的日子（每次读数据时刷新）：日期 → 备注 */
let LEAVE = new Map<string, string>();
function loadLeaves(s: State) {
  LEAVE = new Map();
  for (const l of s.leaves ?? []) for (let d = l.start; d <= l.end; d = shiftDay(d, 1)) LEAVE.set(d, l.note ?? "");
}
const isWorkday = (ymd: string) => !isWeekend(ymd) && !LEAVE.has(ymd);
/** 从 ymd 起（含当天，非工作日往后挪）数第 n 个工作日之后的那天；n=0 就是第一个工作日 */
function workdayAfter(ymd: string, n: number): string {
  let d = ymd;
  while (!isWorkday(d)) d = shiftDay(d, 1);
  for (let k = 0; k < n; k++) { d = shiftDay(d, 1); while (!isWorkday(d)) d = shiftDay(d, 1); }
  return d;
}
/** 迭代三周一次，以 2026-12-07 为基准 */
const ITER_BASE = "2026-12-07";
const iterAt = (k: number) => shiftDay(ITER_BASE, 21 * k);
/** 排得上的第一个迭代：有深度介入页要在上一个迭代发版日（开工前一天）前过完稿，否则开工日前完成 */
function fitIteration(end: string, after: string | undefined, deep: boolean): string {
  for (let k = -6; k < 40; k++) {
    const d = iterAt(k);
    if (after && d <= after) continue;
    const prev = iterAt(k - 1);
    if (end <= (deep ? prev : shiftDay(prev, 1))) return d;
  }
  return iterAt(40);
}

// ---- 建议排期：按截止日先后，把手上的需求一条条排进你的工作日 ----
export type SuggestItem = {
  id: string;
  name: string;
  lane: Lane;
  order: number;
  start: string;
  end: string;
  days: number;
  deadline?: string;
  deadlineLabel?: string;
  /** ok 按时 / tight 偏紧（1 天内）/ late 赶不上 / overdue 截止已过 / free 没有截止 */
  fit: "ok" | "tight" | "late" | "overdue" | "free";
  lateDays: number;
  blocked: boolean;
  devStarted: boolean;
  advice: string;
  /** postpone：建议往后排；degrade：建议降级或先出不卡的页 */
  action?: "postpone" | "degrade" | "meegle";
  toIteration?: string;
  meegle?: { start: string; end: string; status: string };
  manual?: boolean;
  /** 已定排期的来源：看板上手动定的，或 Meegle「UI/UX 设计」节点已排的 */
  plannedFrom?: "manual" | "meegle";
};
export type SuggestPlan = { items: SuggestItem[]; totalDays: number; finish?: string; lateCount: number; today: string };
/** 假设产品几个工作日内答复卡住的 P0 */
const ANSWER_DAYS = 3;
export function suggestPlan(cards: Card[], writes: State["sched_writes"] = {}): SuggestPlan {
  const today = todayYmd();
  const active = cards.filter((c) => ["me", "pm", "ai"].includes(c.lane));
  // 已定的设计期：你在看板上手动定的优先；没有时用 Meegle「UI/UX 设计」节点已排的计划起止（团队已经排好，不再另行建议）
  const planned = (c: Card) => {
    const w = writes?.[c.id];
    if (w?.manual) return { ...w, from: "manual" as const };
    const my = c.sched?.my;
    if (my?.start && my.end && my.end >= today) {
      let days = 0;
      for (let d = my.start; d <= my.end; d = shiftDay(d, 1)) if (isWorkday(d)) days++;
      return { start: my.start, end: my.end, days: Math.max(1, days), meegle: "done", manual: true, from: "meegle" as const };
    }
    return undefined;
  };
  // 已定排期占着的日子，和请假一样不能再排别的需求
  const taken = new Set<string>();
  for (const c of active) {
    const w = planned(c);
    if (w) for (let d = w.start; d <= w.end; d = shiftDay(d, 1)) taken.add(d);
  }
  // 能排活的工作日：跳过周末、请假、手动排期占用的日子
  const free: string[] = [];
  for (let d = workdayAfter(today, 0); free.length < 400; d = shiftDay(d, 1)) if (isWorkday(d) && !taken.has(d)) free.push(d);
  const at = (u: number) => free[Math.min(free.length - 1, Math.max(0, Math.floor(u + 1e-9)))];
  const rows = active.map((c) => {
    const marks = c.sched ? keyMarks(c.sched) : [];
    const last = [...marks].sort((a, b) => a.date.localeCompare(b.date)).pop();
    // 截止日优先级：预审算出的截止节点 > 研发开工日前一天 > Meegle 上「UI/UX 设计」节点的计划结束日
    // （手动加入、长周期跨迭代的需求常常只有最后这个，按迭代倒推会失真）
    const myEnd = c.sched?.my?.end;
    const deadline = last?.date ?? (c.sched?.start ? shiftDay(c.sched.start, -1) : myEnd);
    const blocked = c.p0.some((p) => !p.answer) && !c.drafted;
    const devStarted = !!c.sched?.start && c.sched.start <= today;
    return { c, deadline, deadlineLabel: last?.label ?? (c.sched?.start ? "研发开工前" : myEnd ? "Meegle 设计排期" : undefined), blocked, devStarted, days: Math.max(0.5, c.remaining ?? 1) };
  });
  // 截止早的先做；同一天截止：AI 已出稿的（快审快）、研发已开工的在前，再按工作量小的在前；没有截止的最后
  rows.sort(
    (a, b) =>
      (a.deadline ?? "9999").localeCompare(b.deadline ?? "9999") ||
      Number(!!b.c.drafted) - Number(!!a.c.drafted) ||
      Number(b.devStarted) - Number(a.devStarted) ||
      a.days - b.days,
  );
  let cursor = 0;
  const items: SuggestItem[] = rows.map((r, i) => {
    const fixed = planned(r.c);
    let start: string, end: string;
    if (fixed) {
      // 你手动定的：照你的日期，不占后面需求的排序位置
      start = fixed.start;
      end = fixed.end;
    } else {
      const earliest = r.blocked ? ANSWER_DAYS : 0;
      const startU = Math.max(cursor, earliest);
      const endU = startU + r.days;
      cursor = endU;
      start = at(startU);
      end = at(Math.ceil(endU) - 1);
    }
    let fit: SuggestItem["fit"] = "free";
    let lateDays = 0;
    if (r.deadline) {
      if (r.deadline < today) { fit = "overdue"; lateDays = dayDiff(end) - dayDiff(r.deadline); }
      else if (end > r.deadline) { fit = "late"; lateDays = Math.round((Date.parse(end) - Date.parse(r.deadline)) / 86_400_000); }
      else fit = workdayAfter(end, 1) > r.deadline ? "tight" : "ok";
    }
    // 设计期和截止日都取自 Meegle 同一个排期时不自比
    if (fixed?.from === "meegle" && r.deadlineLabel === "Meegle 设计排期") { fit = "free"; lateDays = 0; }
    let advice = "";
    let action: SuggestItem["action"];
    let toIteration: string | undefined;
    if (fit === "late" || fit === "overdue") {
      if (r.devStarted) {
        advice = "研发已开工：建议降级处理，或先出不卡的页、深度介入页晚进研发";
        action = "degrade";
      } else {
        toIteration = fitIteration(end, r.c.sched?.iteration, (r.c.cells?.deep ?? 0) > 0);
        advice = `建议往后排到 ${md(toIteration)} 迭代`;
        action = "postpone";
      }
    } else {
      advice =
        fit === "tight" ? "排得上，但只剩不到 1 天余量" : fit === "free" ? (r.c.sched?.iteration ? `已定 ${md(r.c.sched.iteration)} 迭代，但还没算出截止日（缺研发开工日和设计排期），排在最后` : "还没定迭代和截止日，排在最后") : `赶得上，离截止还有 ${Math.max(0, Math.round((Date.parse(r.deadline!) - Date.parse(end)) / 86_400_000))} 天余量`;
      if (/^\d+$/.test(r.c.id) || r.c.id.startsWith("demo-") || r.c.meegleId) action = "meegle";
    }
    if (r.blocked && !fixed) advice += `（先等产品答复，按 ${ANSWER_DAYS} 个工作日估）`;
    if (fixed) {
      let off = 0;
      for (let d = fixed.start; d <= fixed.end; d = shiftDay(d, 1)) if (LEAVE.has(d) && !isWeekend(d)) off++;
      const who = fixed.from === "meegle" ? "团队已在 Meegle「UI/UX 设计」节点排好，照这个来" : "你定的排期";
      advice = (fit === "free" ? who : `${who} · ${advice}`) + (off ? `（中间有 ${off} 天请假）` : "");
    }
    const w = writes?.[r.c.id];
    return {
      id: r.c.id, name: r.c.name, lane: r.c.lane, order: i + 1, start, end, days: fixed?.days ?? r.days,
      deadline: r.deadline, deadlineLabel: r.deadlineLabel, fit, lateDays, blocked: r.blocked, devStarted: r.devStarted,
      advice, action: fixed && action === "meegle" && fixed.meegle !== "local" ? undefined : action, toIteration, manual: !!fixed, ...(fixed ? { plannedFrom: fixed.from } : {}),
      ...(w ? { meegle: { start: w.start, end: w.end, status: w.meegle } } : {}),
    };
  });
  return {
    items,
    totalDays: Math.ceil(rows.reduce((a, r) => a + r.days, 0) * 2) / 2,
    finish: items.length ? items[items.length - 1].end : undefined,
    lateCount: items.filter((x) => x.fit === "late" || x.fit === "overdue").length,
    today,
  };
}
/** 给机器人用：某一条需求现在的建议排期 */
export function suggestFor(wid: string): SuggestItem | undefined {
  const { cards } = buildCards();
  return suggestPlan(cards.filter((c) => !c.test || c.id === wid), loadState().sched_writes).items.find((x) => x.id === wid);
}
// ---- 下个迭代的排期提醒：开工前 10 个工作日该排了；之后出现新情况再提醒 ----
export type ReviewNudge = {
  iteration: string;
  start: string;
  reviewBy: string;
  workdaysLeft: number;
  itemIds: string[];
  reasons: { key: string; text: string; names: string[] }[];
};
const REVIEW_AHEAD = 10;
export function reviewNudge(): ReviewNudge | undefined {
  const { cards: all } = buildCards();
  const cards = all.filter((c) => !c.test);
  computeConflicts(cards);
  const st = loadState();
  const today = todayYmd();
  // 下一个还没开工的迭代：开工日 = 上一个迭代发版后一天
  let k = -6;
  while (shiftDay(iterAt(k - 1), 1) <= today && k < 60) k++;
  const iteration = iterAt(k);
  const start = shiftDay(iterAt(k - 1), 1);
  let reviewBy = start;
  for (let n = 0; n < REVIEW_AHEAD; ) { reviewBy = shiftDay(reviewBy, -1); if (isWorkday(reviewBy)) n++; }
  let workdaysLeft = 0;
  for (let d = today; d < start; d = shiftDay(d, 1)) if (isWorkday(d)) workdaysLeft++;
  const inIter = cards.filter((c) => ["me", "pm", "ai"].includes(c.lane) && c.sched?.iteration === iteration);
  const postponedIn = cards.filter((c) => c.lane === "later" && c.postpone?.to_iteration === iteration);
  const ack = st.sched_reviews?.[iteration];
  const since = ack ? Date.parse(ack.at) : 0;
  const reasons: ReviewNudge["reasons"] = [];
  const add = (key: string, text: string, list: Card[] = []) => reasons.push({ key, text, names: list.map((c) => c.name) });
  if (today >= reviewBy && (!ack || ack.at.slice(0, 10) < reviewBy)) add("due", `离开工（${md(start)}）还有 ${workdaysLeft} 个工作日`);
  if (ack) {
    const fresh = inIter.filter((c) => !ack.ids.includes(c.id));
    if (fresh.length) add("new", `新进 ${fresh.length} 条`, fresh);
    const pin = postponedIn.filter((c) => Date.parse(c.postpone!.at) > since && !ack.ids.includes(c.id));
    if (pin.length) add("postponed", `往后排进来 ${pin.length} 条`, pin);
    const redo = inIter.filter((c) => Object.values(st.drafts ?? {}).some((d) => d.job.work_item_id === c.id && d.job.redo_of && Date.parse(d.job.created_at) > since));
    if (redo.length) add("redo", `重出 ${redo.length} 条`, redo);
    const lv = (st.leaves ?? []).filter((l) => Date.parse(l.at) > since && l.end >= today && l.start < start);
    if (lv.length) add("leave", `新登记请假 ${lv.length} 段`);
  } else if (postponedIn.length && today >= reviewBy) {
    add("postponed", `往后排进来 ${postponedIn.length} 条`, postponedIn);
  }
  const stuck = inIter.filter((c) => c.lane === "pm" && c.since && days(c.since) >= 3);
  if (stuck.length) add("stuck", `${stuck.length} 条等产品答复超过 3 天`, stuck);
  const clash = [...inIter, ...postponedIn].filter((c) => c.conflict);
  if (clash.length) add("clash", `排期冲突 ${clash.length} 处`, clash);
  return { iteration, start, reviewBy, workdaysLeft, itemIds: [...inIter, ...postponedIn].map((c) => c.id), reasons };
}

/** 「轮到你」的需求，给每日汇总列「还在等你的」用；按等得最久排 */
export function myTodoCards(): { id: string; name: string; next: string }[] {
  return buildCards()
    .cards.filter((c) => c.lane === "me" && !c.test)
    .sort((a, b) => (a.since?.getTime() ?? 0) - (b.since?.getTime() ?? 0))
    .map((c) => ({ id: c.id, name: c.name, next: c.status }));
}

export function suggestAll(): SuggestItem[] {
  const { cards } = buildCards();
  return suggestPlan(cards.filter((c) => !c.test), loadState().sched_writes).items;
}

export function schedPlan(wid: string) {
  const { cards } = buildCards();
  const c = cards.find((x) => x.id === wid);
  if (!c) throw new Error("找不到这条需求");
  const st = loadState();
  const item = suggestPlan(cards.filter((x) => !x.test || x.id === wid), st.sched_writes).items.find((x) => x.id === wid);
  const cur = st.sched_writes?.[wid];
  const eff = effortOf(c.cells ?? { deep: 0, down: 0, light: 0, none: 0, known: false, pages: [] }, !!c.drafted);
  return {
    name: c.name,
    start: cur?.start ?? item?.start ?? workdayAfter(todayYmd(), 0),
    end: cur?.end ?? item?.end ?? workdayAfter(todayYmd(), Math.max(0, Math.ceil(eff.days) - 1)),
    suggested: item && !item.manual ? { start: item.start, end: item.end } : undefined,
    deadline: item?.deadline,
    deadlineLabel: item?.deadlineLabel,
    effort: eff.days,
    effortText: eff.text,
    current: cur ? { start: cur.start, end: cur.end, meegle: cur.meegle } : undefined,
    leaveDates: [...LEAVE.keys()],
    others: windowsOf(cards).filter((w) => w.id !== wid),
    meegleOk: /^\d+$/.test(wid) || /^\d+$/.test(String((readShadow()?.items[wid] as Record<string, any> | undefined)?.meegle_id ?? "")),
  };
}

export function handoffPlan(wid: string) {
  const { cards } = buildCards();
  const c = cards.find((x) => x.id === wid);
  if (!c) throw new Error("找不到这条需求");
  const st = loadState();
  const open = c.p0.filter((p) => !p.answer).map((p) => p.short);
  const answered = c.p0.filter((p) => p.answer).map((p) => `${p.short} → ${p.answer}`);
  const link = (label: string) => c.links.find((l) => l.label === label)?.url;
  const lines = [
    `Hi，「${c.name}」的设计转给你接手啦，交接一下现在的情况：`,
    `• 现在：${c.status}${c.sched?.iteration ? ` · ${md(c.sched.iteration)} 迭代` : ""}${c.cells?.known ? ` · ${triageText(c.cells)}` : ""}`,
    open.length ? `• 还没定的 P0：${open.join("、")}${c.pm ? `（产品 ${c.pm}）` : ""}` : "",
    answered.length ? `• 产品已经答复：${answered.join("；")}` : "",
    c.mySched ? `• 我排的设计期：${md(c.mySched.start)}～${md(c.mySched.end)}` : "",
    c.attach?.url ? `• AI 出的稿子：${c.attach.url}` : "",
    ["预审详情", "产品版", "PRD", trackerLabel()].map((l) => (link(l) ? `${l}：${link(l)}` : "")).filter(Boolean).map((x) => `• ${x}`).join("\n"),
    "有不清楚的随时找我～",
  ].filter(Boolean);
  return { name: c.name, text: lines.join("\n"), designers: st.designers ?? [], meegleOk: TRACKER === "meegle" && !!(/^\d+$/.test(wid) || c.meegleId) };
}

/** 「发给产品研发看」弹框的默认值：收件人默认这条的产品，消息带分享页和链接 */
export function reviewSharePlan(jobId: string) {
  const st = loadState();
  const d = st.drafts?.[jobId];
  if (!d) throw new Error("找不到这份稿子");
  const wid = d.job.work_item_id;
  const { cards } = buildCards();
  const c = cards.find((x) => x.id === wid);
  if (!c) throw new Error("找不到这条需求");
  const it = (readShadow()?.items[wid] ?? {}) as Record<string, any>;
  const pmEmail = String(it.pm_email ?? Object.values(st.requests ?? {}).find((r) => r.req.work_item_id === wid)?.req.pm_email ?? "");
  const link = (label: string) => c.links.find((l) => l.label === label)?.url;
  const lines = [
    `Hi，「${c.name}」的设计稿出好了，想约个时间一起过一下：`,
    c.attach?.url ? `• 分享页：${c.attach.url}${c.attach.pages ? `（${c.attach.pages} 页）` : ""}` : "",
    c.desc ? `• 重点看：${c.desc}` : "",
    ["PRD", trackerLabel()].map((l) => (link(l) ? `• ${l}：${link(l)}` : "")).filter(Boolean).join("\n"),
    "有意见可以直接回我，或者约个时间一起过～",
  ].filter(Boolean);
  const to = pmEmail ? [{ name: c.pm ?? pmEmail.split("@")[0], email: pmEmail, title: "产品" }] : [];
  return { name: c.name, text: lines.join("\n"), to, noShare: !c.attach?.url };
}

function syncTip(): string {
  const st = syncStatus();
  if (st.running) return "正在同步 Meegle…";
  const base = "刷新：马上检查出稿、产品答复，并在后台重新拉取 Meegle 的当前节点、迭代、设计排期（约 1～3 分钟）";
  if (!st.last) return base;
  return `${base}。上次同步 ${hm(new Date(st.last.at))}${st.last.failed ? `，${st.last.failed} 条没拉到` : ""}`;
}

export type PostponePlan = {
  name: string;
  from?: string;
  loadDays: number;
  loadCount: number;
  days: number;
  effortText: string;
  start: string;
  end: string;
  to: string;
  comment: string;
  pm?: string;
};
/** 「往后排」弹框的默认值：排在你手上其他需求之后 */
export function postponePlan(wid: string, override?: { start?: string; end?: string }): PostponePlan {
  const { cards } = buildCards();
  const c = cards.find((x) => x.id === wid);
  if (!c) throw new Error("找不到这条需求");
  // 排在它前面的：同一迭代或更早迭代、还在做的需求（没定迭代的也算）；更晚迭代的不挡它
  const mine = c.sched?.iteration ?? "9999-12-31";
  const others = cards.filter(
    (x) => x.id !== wid && ["me", "pm", "ai"].includes(x.lane) && (c.test || !x.test) && (x.sched?.iteration ?? "0000") <= mine,
  );
  const loadDays = Math.ceil(others.reduce((a, x) => a + (x.remaining ?? 0), 0) * 2) / 2;
  const eff = effortOf(c.cells ?? { deep: 0, down: 0, light: 0, none: 0, known: false, pages: [] }, !!c.drafted);
  const today = todayYmd();
  const start = workdayAfter(shiftDay(today, 1), Math.ceil(loadDays));
  const end = workdayAfter(start, Math.max(0, Math.ceil(eff.days) - 1));
  const from = c.sched?.iteration;
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  if (override?.start && override.end && ymd.test(override.start) && ymd.test(override.end) && override.end >= override.start) {
    return finishPlan(c, others.length, loadDays, eff, override.start, override.end, from);
  }
  return finishPlan(c, others.length, loadDays, eff, start, end, from);
}
function finishPlan(c: Card, loadCount: number, loadDays: number, eff: { days: number; text: string }, start: string, end: string, from?: string): PostponePlan {
  const to = fitIteration(end, from, (c.cells?.deep ?? 0) > 0);
  const cn = (x: string) => `${Number(x.slice(5, 7))} 月 ${Number(x.slice(8, 10))} 日`;
  const comment = [
    `【设计排期调整】这条需求的设计${from ? `在 ${from.replace(/-/g, ".")} 迭代` : "这个迭代"}排不下了，需要往后推。`,
    `- 原因：设计手上同期还有 ${loadCount} 条需求，约 ${loadDays} 个工作日`,
    `- 预估设计排期：${cn(start)} ～ ${cn(end)}（约 ${eff.days} 个工作日）`,
    `- 建议跟 ${to.replace(/-/g, ".")} 迭代，前端开工前完成过稿`,
    "如果必须本迭代上线，或者优先级要调整，请在这里回复，我再重新排。",
  ].join("\n");
  return { name: c.name, from, loadDays, loadCount, days: eff.days, effortText: eff.text, start, end, to, comment, pm: c.pm };
}
const dayDiff = (d: string) => Math.round((Date.parse(d) - Date.parse(todayYmd())) / 86_400_000);
const md = (d: string) => `${Number(d.slice(5, 7))}.${d.slice(8, 10)}`;

/** 出稿助手的几步，和提示词里写 progress.json 的 step 对应 */
const PROGRESS_STEPS = ["读需求", "画布出稿", "导出截图", "上传分享页", "写结果"];
/**
 * 出稿进度：出稿助手写的 draft-results/<id>/progress.json（{step, text, canvas_url}）；
 * 没写（旧提示词跑的）就按已经生成的文件推断。
 */
function draftProgress(id: string): { n: number; text?: string; canvas_url?: string } | undefined {
  const dir = join(BASE, "draft-results", id);
  try {
    const p = JSON.parse(readFileSync(join(dir, "progress.json"), "utf8"));
    const n = Math.min(Math.max(Number(p.step) || 1, 1), PROGRESS_STEPS.length);
    return { n, text: typeof p.text === "string" ? p.text.slice(0, 120) : undefined, canvas_url: typeof p.canvas_url === "string" && p.canvas_url.startsWith("https://claude.ai/") ? p.canvas_url : undefined };
  } catch {}
  if (!existsSync(dir)) return { n: 1 };
  if (existsSync(join(dir, "share.html"))) return { n: 4 };
  if (existsSync(join(dir, "demo.zip"))) return { n: 3 };
  return { n: 2 };
}
/** 按需求找最近一次没取消的出稿（含手动关联的，它们可能没挂在预审记录下） */
function lastLiveDraft(s: State, wid: string): DraftEntry | undefined {
  return Object.values(s.drafts ?? {})
    .filter((d) => d.job.work_item_id === wid && d.status !== "cancelled")
    .sort((a, b) => a.job.created_at.localeCompare(b.job.created_at))
    .pop();
}
/** 这一版没导出分享页（比如设计系统换新版只改了画布）：用同一需求更早一版的分享页，标明是旧导出 */
function prevPreview(s: State, d: DraftEntry): { url: string } | undefined {
  if (d.result?.preview?.url || d.result?.share_url) return;
  const prev = Object.values(s.drafts ?? {})
    .filter((x) => x.job.work_item_id === d.job.work_item_id && x.job.created_at < d.job.created_at && (x.result?.preview?.url || x.result?.share_url))
    .sort((a, b) => a.job.created_at.localeCompare(b.job.created_at))
    .pop();
  const url = prev?.result?.preview?.url ?? prev?.result?.share_url;
  return url ? { url } : undefined;
}
/** 稿子没有分享页时：生成分享页（或显示正在生成） */
function shareBtn(s: State, d: DraftEntry, c: Card): Btn[] {
  if (d.result?.share_url) return [];
  const jobs = Object.values(s.share_jobs ?? {}).filter((j) => j.draft_id === d.job.id).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const last = jobs[jobs.length - 1];
  if (last && (last.status === "queued" || last.status === "running"))
    return [{ label: last.status === "running" ? "分享页生成中…" : "分享页排队中…", disabled: true, spin: last.status === "running", tip: "出稿助手在截图、做分享页，好了这里会变成「打开预览」，Slack 里也会回一句" }];
  if (last?.status === "failed") c.extra.push(`上次分享页没生成：${last.error ?? "原因不明"}`);
  return [{ label: "生成分享页", act: "share", arg: d.job.id }];
}
function attachOf(d: DraftEntry, url?: string, stale = false): NonNullable<Card["attach"]> {
  return {
    url,
    pages: d.result?.pages?.length || d.job.pages.length,
    at: parseTime(d.result?.finished_at) ?? parseTime(d.job.created_at),
    shots: Math.min((d.result?.screenshots ?? []).length, 6),
    job: d.job.id,
    where: url ? `${d.result?.canvas_url ? "Claude Design 分享页" : "分享页"}${stale ? "（上次导出）" : ""}` : d.result?.preview?.steps ? "本机预览" : "截图",
  };
}
// 只用看板时没有聊天消息可跳
const slack = (ref: MsgRef | undefined, label: string, primary = false): Btn[] =>
  ref && !BOARD_ONLY ? [{ label, href: `/go?c=${encodeURIComponent(ref.channel)}&t=${encodeURIComponent(ref.ts)}`, primary }] : [];

function buildCards(): { cards: Card[]; weekly?: string; ledger?: string } {
  const s = loadState();
  loadLeaves(s);
  const shadow = readShadow();
  // 机器人排队还没写进 state.json 的修改（定时任务在跑时）也算上
  const items: Record<string, Record<string, any>> = structuredClone(shadow?.items ?? {});
  for (const p of s.pending_patches ?? []) {
    const it = (items[p.work_item_id] ??= {});
    for (const [k, v] of Object.entries(p.patch)) v === null ? delete it[k] : (it[k] = v);
  }
  const replies = readReplies();
  const week = readJson<WeekRow[]>(join(BASE, "week-rows.json")) ?? [];
  const ones = new Map(week.map((w) => [w.id, w.one]));

  const ids = new Set<string>([
    ...Object.keys(items),
    ...Object.keys(s.reviews ?? {}),
    ...Object.values(s.requests).map((r) => r.req.work_item_id),
    ...Object.values(s.drafts ?? {}).map((d) => d.job.work_item_id),
  ]);

  const cards: Card[] = [];
  for (const id of ids) {
    const it = items[id] ?? {};
    const rv = s.reviews?.[id];
    const r = rv?.review;
    // 测试请求只算在测试需求上，不污染正式需求
    const reqs = Object.values(s.requests).filter((q) => q.req.work_item_id === id && (isTest(id) || !isTest(q.req.id)));
    const sentReqs = reqs.filter((q) => q.status === "sent_to_pm");
    const answeredReqs = reqs.filter((q) => q.status === "answered");
    const waitingDesigner = reqs.find((q) => q.status === "awaiting_designer");
    const myReplies = replies.filter((x) => x.work_item_id === id && (isTest(id) || !isTest(x.request_id ?? "")));

    // 产品答过的 P0
    const answers = new Map<string, string>();
    let answeredAt: Date | undefined;
    for (const a of [...answeredReqs.flatMap((q) => q.answers ?? []), ...myReplies.flatMap((x) => x.answers ?? [])]) {
      const t = [a.choice, a.note].filter(Boolean).join("；");
      if (t) answers.set(a.short, t);
    }
    for (const t of [...answeredReqs.map((q) => parseTime(q.answered_at)), ...myReplies.map((x) => parseTime(x.answered_at))])
      if (t && (!answeredAt || t > answeredAt)) answeredAt = t;
    const hasAnswer = answers.size > 0 || !!answeredAt;
    const lastAnswerMsg = answeredReqs.filter((q) => q.answer_msg).sort((a, b) => (b.answered_at ?? "").localeCompare(a.answered_at ?? ""))[0]?.answer_msg;

    const p0Short: string[] = r?.p0?.map((p) => p.short) ?? (Array.isArray(it.p0) ? it.p0 : []);
    const pmName =
      reqs.find((q) => q.req.pm_name)?.req.pm_name ?? r?.pm?.name ?? (it.pm_email ? String(it.pm_email).split("@")[0] : undefined);

    const links: Card["links"] = [];
    const add = (label: string, url?: unknown) => typeof url === "string" && url && links.push({ label, url });
    add("预审详情", r?.links.report_doc ?? it.report_doc_url);
    add("产品版", r?.links.pm_doc ?? it.pm_doc_url);
    add("PRD", r?.links.prd ?? it.prd_url);
    const tid = meegleUrl(id) ? id : typeof it.meegle_id === "string" ? it.meegle_id : undefined;
    add(trackerLabel(), r?.links.meegle ?? (tid ? meegleUrl(tid) : undefined));

    const c: Card = {
      id,
      name: String(it.name ?? r?.req_name ?? reqs[0]?.req.req_name ?? id),
      one: r?.one_liner ?? ones.get(id),
      overview: readOverview(r?.report_path ?? (typeof it.report === "string" ? it.report : undefined), BASE),
      solution: r?.solution?.verdict ? r.solution : undefined,
      prdType: r?.prd_type ?? it.prd_type,
      lane: "me",
      status: "",
      tone: "accent",
      p0: p0Short.map((short) => ({ short, answer: answers.get(short) })),
      pm: pmName,
      links,
      step: 1,
      extra: [],
      test: isTest(id) || isTest(rv?.review.id ?? "") || String(it.name ?? "").includes("测试"),
      acts: [],
      menu: [],
      events: [],
    };

    const answeredSet = new Set(answers.keys());
    const okPages = (r?.pages ?? []).filter((p) => pageState(p, answeredSet) === "ok").length;
    const autoDraft = !!s.auto_draft?.[id];
    const forcePending = !!it.force_review;
    const reviewBtn: Btn = forcePending
      ? { label: "已安排重新预审", disabled: true, tip: "下次定时运行（30 分钟内）会重跑这条" }
      : { label: "重新预审", act: "force", arg: id };
    const d = lastLiveDraft(s, id);
    // 定时任务写 pm_request 时也会记 pm_requested_at（只是「排给你确认」）；机器人这边一条请求都没有时，才是上线前旧工作流真发出去的
    const legacySent = !!it.pm_requested_at && reqs.length === 0;
    const pmAsked = sentReqs.length > 0 || legacySent;
    const baseStep = hasAnswer ? 3 : pmAsked ? 2 : 1;
    /** 机器人上线前预审的需求，Slack 里没有带按钮的消息，先重新预审 */

    const pp = s.postpones?.[id];
    const ho = s.handoffs?.[id];
    if (ho) {
      const mState: Record<string, string> = { queued: "Meegle 正在改", done: "Meegle 已改成 TA", failed: `Meegle 没改上${ho.meegle_error ? `：${ho.meegle_error}` : ""}`, skip: "没改 Meegle" };
      Object.assign(c, {
        lane: "handed", status: `已转给 ${ho.to_name}`, tone: "mute",
        hint: `${hm(new Date(ho.at))} 转给 ${ho.to_name}（${ho.to_email}）· ${ho.slack === "sent" ? "已私信交接信息" : ho.slack === "failed" ? "私信没发出去" : "没私信"} · ${mState[ho.meegle]}`,
      });
      c.acts.push({ label: "收回", act: "unhandoff", arg: id, confirm: "收回到你的看板？Meegle 上的 UI & UX 角色不会自动改回来。", tip: "收回到你的看板；Meegle 上的角色不会自动改回来" });
    } else if (it.no_design || rv?.no_design) {
      Object.assign(c, { lane: "parked", status: "不需要设计", tone: "mute", step: 0 });
      c.acts.push({ label: "恢复", act: "undesign", arg: id });
    } else if (pp) {
      const mState: Record<string, string> = { queued: "Meegle 正在写", done: "已写进 Meegle", failed: `Meegle 没写上${pp.meegle_error ? `：${pp.meegle_error}` : ""}`, skip: "没写 Meegle" };
      Object.assign(c, {
        lane: "later", status: "已往后排", tone: "mute", postpone: pp,
        hint: `排到 ${pp.to_iteration ? md(pp.to_iteration) : "下个"} 迭代，预估设计 ${md(pp.start)}～${md(pp.end)}（${pp.days} 天）· ${mState[pp.meegle]}`,
      });
      c.acts.push({ label: "恢复", act: "unpostpone", arg: id, tip: "恢复到本迭代处理；Meegle 上的评论和排期不会自动撤回，需要的话自己改" });
    } else if (d) {
      const created = parseTime(d.job.created_at);
      const finished = parseTime(d.result?.finished_at);
      switch (d.status) {
        case "queued":
          Object.assign(c, { lane: "ai", status: "排队等出稿", tone: "calm", since: created, step: 4, hint: "出稿助手每 10 分钟领一次任务", busy: "queued" });
          c.menu.push({ label: "取消出稿", act: "cancel", arg: d.job.id, confirm: "取消这次出稿？" }, ...slack(d.status_msg, "在 Slack 里看"));
          break;
        case "running":
        case "redone": {
          const manual = d.job.id.includes("-linked-");
          Object.assign(c, {
            lane: "ai",
            status: manual ? "出稿中（手动）" : d.job.redo_of ? "AI 按意见重出" : "AI 出稿中",
            tone: "run",
            since: created,
            step: 4,
            next: d.job.canvas_url ? "接着改上次的 Claude Design 画布" : manual ? `分支 ${d.job.branch}` : "在 Claude Design 里出稿",
            busy: "running",
          });
          if (manual && d.status === "running") c.acts.push({ label: "已出完，待快审", dialog: "linkdone", arg: d.job.id });
          const pg = !manual && d.status === "running" ? draftProgress(d.job.id) : undefined;
          if (pg) {
            c.status = `${c.status} · ${pg.n}/${PROGRESS_STEPS.length} ${PROGRESS_STEPS[pg.n - 1]}`;
            if (pg.text) c.next = pg.text;
            const canvas = pg.canvas_url ?? d.job.canvas_url;
            if (canvas)
              c.acts.push({
                label: "看画布（正在出）",
                href: canvas,
                tip: "打开 Claude Design 画布，出稿助手一屏一屏写进去，刷新就能看到最新的；先别动手改，等出完再调",
              });
          }
          c.menu.push(...slack(d.status_msg, "在 Slack 里看"));
          break;
        }
        case "done": {
          Object.assign(c, { lane: "me", status: "稿子出好了，待快审", tone: "accent", since: finished ?? created, step: 5 });
          const n = (d.result?.screenshots ?? []).length;
          if (n) c.shots = { job: d.job.id, n: Math.min(n, 6) };
          ({ summary: c.summary, todo: c.todo } = splitSummary(d.result));
          c.checks = Object.entries(d.result?.checks ?? {}).map(([k, v]) => `${k === "lint" ? "lint" : "设计规范检查"}：${v}`);
          c.acts.push({ label: "快审通过", act: "approve", arg: d.job.id, primary: true }, { label: "重出", dialog: "redo", arg: d.job.id, note: pastFeedback(s, d.job.work_item_id) });
          const old = prevPreview(s, d);
          const previewUrl = d.result?.preview?.url ?? d.result?.share_url ?? old?.url;
          c.attach = attachOf(d, previewUrl, !!old);
          if (old) c.extra.push("预览是上一次导出的，这一版只改了画布；要更新点「⋯ → 画布改完了，重新导出分享页」");
          // 预审在出稿之后又跑过：稿子是按旧预审出的，提示一下（重出会自动用新预审）
          if (r && d.job.review_id && r.id !== d.job.review_id && (parseTime(r.reviewed_at)?.getTime() ?? 0) > (created?.getTime() ?? 0))
            c.extra.push(`预审 ${r.reviewed_at.slice(5)} 更新过，这版按旧预审出；重出会用新的`);
          if (previewUrl) c.acts.push({ label: "打开预览", href: previewUrl });
          else {
            c.acts.push(...shareBtn(s, d, c));
            if (d.result?.preview?.steps) c.hint = `本机预览：${d.result.preview.steps}`;
          }
          c.acts.push(...claudeBtn(d));
          if (d.result?.canvas_url) c.menu.push({ label: "画布改完了，重新导出分享页", act: "share", arg: d.job.id });
          c.menu.push({ label: "快审通过，直接标记已完成", act: "approve_done", arg: d.job.id, confirm: "跳过过稿，直接标记已完成？" }, ...slack(d.result_msg, "在 Slack 里看"));
          break;
        }
        case "failed":
          Object.assign(c, { lane: "me", status: "出稿失败", tone: "danger", since: finished ?? created, step: 4, hint: d.result?.error ? `原因：${d.result.error}` : undefined });
          c.acts.push({ label: "重试", act: "retry", arg: d.job.id, primary: true });
          c.menu.push(...slack(d.result_msg, "在 Slack 里看"));
          break;
        case "approved": {
          const finishedAll = d.stage === "已完成";
          Object.assign(c, {
            lane: "done",
            status: finishedAll ? "已完成" : d.stage ?? "待过稿",
            tone: "ok",
            since: parseTime(d.approved_at),
            step: finishedAll ? 7 : 6,
            next: finishedAll ? undefined : d.job.branch,
          });
          const oldA = prevPreview(s, d);
          c.attach = attachOf(d, d.result?.preview?.url ?? d.result?.share_url ?? oldA?.url, !!oldA);
          // Claude Design 画布：过稿中、已完成都直接摆出来（分享页是导出的快照，画布才是最新的）
          const canvasUrl = d.result?.canvas_url ?? d.job.canvas_url;
          if (canvasUrl)
            c.acts.push({ label: "看画布", href: canvasUrl, tip: "打开这份稿子的 Claude Design 画布，看最新的稿子、直接调；分享页是导出时的快照，画布改完要在 ⋯ 里点「画布改完了，重新导出分享页」" });
          if (finishedAll) {
            // 过完稿只留看稿；分享页还没有的给个补的入口
            if (!c.attach.url) c.menu.push(...shareBtn(s, d, c));
            if (canvasUrl) c.menu.push({ label: "画布改完了，重新导出分享页", act: "share", arg: d.job.id });
            if (d.passed_by === "meegle") c.hint = "Meegle「UI/UX 设计」节点走完，自动转成已完成";
            break;
          }
          const shared = d.review_shares?.filter((x) => x.to.length).at(-1);
          if (shared) c.extra.push(`${ago(new Date(shared.at))}前发给 ${shared.to.join("、")} 看过`);
          c.acts.push({ label: "过稿要改", dialog: "changes", arg: d.job.id }, { label: "过稿通过", dialog: "passreview", arg: d.job.id, primary: true });
          if (!c.attach.url) c.menu.push(...shareBtn(s, d, c));
          c.menu.push({ label: shared ? "再发给产品研发看" : "发给产品研发看", dialog: "sharereview", arg: d.job.id });
          if (canvasUrl) c.menu.push({ label: "画布改完了，重新导出分享页", act: "share", arg: d.job.id });
          else c.menu.push(...claudeBtn(d));
          break;
        }
      }
      if (sentReqs.length) {
        c.extra.push(`追问等产品回复 ${ago(parseTime(sentReqs[0].sent_at))}`);
        c.menu.unshift({ label: "催一下产品", dialog: "nudge", arg: id });
        if (BOARD_ONLY) c.menu.unshift({ label: "记下产品答复", dialog: "answer", arg: id });
      }
    } else if (sentReqs.length || (legacySent && p0Short.length > 0 && !hasAnswer && !waitingDesigner)) {
      const q = sentReqs[0] as ReqEntry | undefined;
      const since = q ? parseTime(q.sent_at) : parseTime(it.pm_requested_at);
      const n = q ? q.req.questions.length : (it.pm_p0_requested ?? p0Short).length;
      Object.assign(c, { lane: "pm", status: "等产品回复", tone: "calm", since, step: 2 });
      void n;
      if (!q) {
        // 机器人上线前用旧工作流发的：产品只收到文档链接，没有答复表单
        c.acts.push({ label: "重新发给产品", dialog: "resend", arg: id, primary: true }, { label: "催一下", dialog: "nudge", arg: id });
        c.hint = "旧方式发的，产品没有答复表单。重发后产品在表单里逐条答，答复自动回填文档和台账。";
      } else {
        if (BOARD_ONLY) {
          // 产品回你以后，把答复贴进来；催一下是复制一段话自己发（用你的 Slack 发时直接发）
          c.acts.push({ label: "记下答复", dialog: "answer", arg: id, primary: true }, { label: "催一下", dialog: "nudge", arg: id });
          const got = q.as_me_reply;
          if (got?.replied) {
            Object.assign(c, { lane: "me", status: "产品回复了，待你核对", tone: "accent" });
            c.extra.push(`AI 从私信里读到 ${got.answers?.length ?? 0}/${q.req.questions.length} 条答复`);
            c.hint = "点「记下答复」核对 AI 读到的答复，改好再记下，之后就能按答复出稿。";
          } else
            c.hint = PM_AS_ME
              ? `已用你的 Slack 发出；每隔一阵会读一次私信，产品回了这里会提示${got ? `（${ago(parseTime(got.checked_at))}前看过）` : ""}。`
              : "产品回你以后，点「记下答复」把答复贴进来，就能按答复出稿。";
        } else c.acts.push({ label: "催一下", dialog: "nudge", arg: id, primary: days(since) >= 2 }, ...slack(rv?.msg, "去 Slack"));
      }
      if (okPages) c.menu.push({ label: `先出 ${okPages} 页`, dialog: "draft", arg: id, tip: `等产品的同时，没被 P0 卡住的 ${okPages} 页可以先出：先列出要出哪几页，确认后才排队` });
    } else if (waitingDesigner) {
      Object.assign(c, { lane: "me", status: "问题待你确认后发产品", tone: "accent", since: parseTime(r?.reviewed_at), step: 1 });
      c.acts.push({ label: "发给产品", dialog: "sendpm", arg: id, primary: true });
      if (okPages) c.acts.push({ label: `先出 ${okPages} 页`, dialog: "draft", arg: id, tip: `没被 P0 卡住的 ${okPages} 页可以先出：先列出要出哪几页，确认后才排队` });
      c.menu.push({ label: "这次不发给产品", act: "decline_pm", arg: id, confirm: "这次的问题先不问产品？" }, ...slack(rv?.msg ?? waitingDesigner.designer_msg, "在 Slack 里看"));
    } else {
      const answered = hasAnswer;
      Object.assign(c, {
        lane: "me",
        status: answered ? "产品答复了，可以出稿" : p0Short.length && !it.pm_requested_at ? "有卡点，待发给产品" : "预审完，可以出稿",
        tone: "accent",
        since: answered ? answeredAt : parseTime(r?.reviewed_at ?? it.reviewed_at),
        step: answered ? 3 : baseStep,
      });
      if (!rv) {
        // 机器人上线前预审的：没有页面清单，一键 = 重新预审 + 结果一到自动出稿
        c.acts.push(
          autoDraft
            ? { label: "正在重新预审…", disabled: true, spin: true, tip: "这条是机器人上线前预审的，还没有页面清单，正在重新预审（通常 10～20 分钟）。产品答过的问题会算作已定、对应页面解锁；预审完按默认勾选自动出稿，不用再点" }
            : { label: "一键出稿", dialog: "draft", arg: id, primary: true, tip: "这条还没有页面清单：先重新预审（30 分钟内），结果一到按默认勾选自动出稿" },
        );
        if (!autoDraft) c.hint = "还没有页面清单，会先重新预审，结果一到按默认勾选自动出稿。";
      } else if (okPages) {
        c.acts.push(
          { label: "一键出稿", dialog: "draft", arg: id, primary: true },
          ...slack(answered ? lastAnswerMsg ?? rv.msg : rv.msg, "去 Slack 自己勾选"),
        );
      } else {
        c.hint = "所有页面都被没答的 P0 卡着，或不在出稿范围";
        c.acts.push(...slack(rv.msg, "去 Slack 看"));
      }
    }

    // ⋯ 菜单：低频操作
    if ((c.lane === "me" || c.lane === "pm") && (!d || d.status === "approved")) c.menu.unshift({ label: "关联已有的稿子", dialog: "link", arg: id });
    if (c.lane !== "parked" && c.lane !== "done" && c.lane !== "later" && c.lane !== "handed") {
      c.menu.push(reviewBtn);
      c.menu.unshift({ label: c.lane && s.sched_writes?.[id] ? "改排期" : "设置排期", dialog: "setsched", arg: id });
      c.menu.push({ label: "转给其他设计师", dialog: "handoff", arg: id });
      if (c.lane !== "ai") c.menu.push({ label: "往后排", dialog: "postpone", arg: id, tip: "这个迭代排不下：估一个设计排期，在 Meegle 评论说明并填进「UI/UX 设计」排期，确认后才写" });
      c.menu.push({ label: "标记不需要设计", act: "nodesign", arg: id, confirm: "标记为不需要设计？台账会改成「暂停」，之后可以在页面底部恢复。" });
      if (rv) c.menu.push(rv.muted ? { label: "恢复私信提醒", act: "unmute", arg: id } : { label: "不再私信提醒", act: "mute", arg: id });
    }
    if (forcePending && !c.acts.some((b) => b.disabled)) c.extra.push("已安排重新预审，30 分钟内重跑");

    c.sched = scheduleOf(it);
    if (s.sched_writes?.[id] && ["me", "pm", "ai"].includes(c.lane)) c.mySched = s.sched_writes[id];
    if (typeof it.meegle_id === "string") c.meegleId = it.meegle_id;
    if (it.meegle_project?.id) c.project = { id: String(it.meegle_project.id), name: String(it.meegle_project.name ?? "") };
    if (Array.isArray(it.meegle_nodes) && it.meegle_nodes.length) {
      c.nodes = it.meegle_nodes;
      c.nodesAt = it.meegle_nodes_at;
    }
    const far = it.far as { design_start?: string; wake_on?: string } | undefined;
    if (far?.design_start && far.wake_on && !["done", "handed", "parked"].includes(c.lane))
      c.far = { design_start: far.design_start, wake_on: far.wake_on, prdChanged: (it.far_prd_changed as { at?: string } | undefined)?.at };
    c.cells = cellsOf(r?.pages, it);
    c.drafted = !!d && ["queued", "running", "redone", "done", "approved"].includes(d.status);
    c.remaining = ["me", "pm", "ai"].includes(c.lane) ? effortOf(c.cells, c.drafted).days : 0;
    const nudges = s.nudges?.[id] ?? [];
    if (nudges.length) c.extra.push(`已催 ${nudges.length} 次，上次 ${ago(parseTime(nudges[nudges.length - 1].at))}前`);

    // 最近进展：从预审、发问、催、答复、出稿、快审这些记录里拼出来
    const ev = c.events;
    const at = (t: unknown, text: string) => {
      const d0 = parseTime(t);
      if (d0) ev.push({ at: d0, text });
    };
    at(r?.reviewed_at ?? it.reviewed_at, "预审完成");
    for (const q of reqs) if (q.sent_at) at(q.sent_at, `${q.origin === "followup" ? "追问" : "问题"}发给 ${q.req.pm_name}（${q.req.questions.length} 处）`);
    if (legacySent) at(it.pm_requested_at, `问题发给产品（${(it.pm_p0_requested ?? p0Short).length} 处，旧方式）`);
    for (const n of s.nudges?.[id] ?? []) at(n.at, `催了 ${n.to}`);
    for (const q of answeredReqs) at(q.answered_at, `${q.req.pm_name} 答复了`);
    if (!answeredReqs.length) for (const x of myReplies) at(x.answered_at, "产品答复了");
    for (const dr of Object.values(s.drafts ?? {}).filter((x) => x.job.work_item_id === id && x.status !== "cancelled")) {
      const manual = dr.job.id.includes("-linked-");
      at(dr.job.created_at, manual ? "关联手动出的稿" : dr.job.redo_of ? "按意见重出" : `开始出稿（${dr.job.pages.length} 页）`);
      if (dr.result?.finished_at && !manual) at(dr.result.finished_at, dr.result.status === "ok" ? "稿子出好了" : "出稿失败");
      if (dr.approved_at) at(dr.approved_at, `快审通过 → ${dr.stage ?? "待过稿"}`);
    }
    ev.sort((a, b) => b.at.getTime() - a.at.getTime());

    // 小卡第二行
    const open = c.p0.filter((p) => !p.answer).map((p) => p.short);
    if (c.lane === "pm") c.desc = open.length ? `在等 ${c.pm ?? "产品"}：${open.join("、")}` : `在等 ${c.pm ?? "产品"} 答复`;
    else if (c.lane === "ai" && d) c.desc = d.job.pages.length ? `出 ${d.job.pages.length} 页：${d.job.pages.map((x) => x.name).join("、")}` : d.job.note ?? c.one;
    else if (d?.status === "done" || d?.status === "approved") {
      const sp = splitSummary(d.result);
      c.desc = sp.summary || c.one;
      if (d.status === "done") c.todo = sp.todo;
    }
    else if (d?.status === "failed") c.desc = c.hint ?? "出稿失败";
    else if (waitingDesigner || (open.length && !it.pm_requested_at && c.lane === "me")) c.desc = `要问产品：${open.join("、")}`;
    else c.desc = c.one;

    // 等太久要提醒：等产品 2 天黄、4 天红；轮到你 2 天黄
    const w = days(c.since);
    c.late = (c.lane === "pm" || c.lane === "me") && w >= 2;
    if (c.lane === "pm") c.tone = w >= 4 ? "danger" : w >= 2 ? "warn" : "calm";
    if (c.lane === "me" && c.tone === "accent" && w >= 2) c.tone = "warn";
    cards.push(c);
  }
  return { cards, weekly: Object.values(shadow?.["weekly_docs" as keyof typeof shadow] ?? {}).pop() as string | undefined, ledger: shadow?.ledger?.url };
}


// ---- 决策流程图：顶栏按钮打开，内容是静态的（规则来自 prd-review 和机器人的实际行为） ----
const FLOW_HTML = `
<div class="fl-bar">
  <div class="fl-tabs" role="tablist">
    <button type="button" role="tab" data-tab="flow" aria-selected="true">需求怎么走</button>
    <button type="button" role="tab" data-tab="ai" aria-selected="false" class="tab-ai">AI 出稿</button>
    <button type="button" role="tab" data-tab="triage" aria-selected="false">页面怎么分流</button>
    <button type="button" role="tab" data-tab="grade" aria-selected="false">问题怎么分档</button>
  </div>
  <button type="button" class="btn" id="flow-close">关闭</button>
</div>

<section class="fl-pane" data-pane="flow">
  <p class="fl-lead">一条需求从进入 Design Sync（或直接进 UI/UX 设计）到完成，每个岔路口谁来决定、往哪走。</p>
  <div class="fl-legend"><span class="who w-auto">自动</span><span class="who w-me">你</span><span class="who w-ai">出稿助手</span><span class="who w-pm">产品</span><span class="fl-dia-mini">◇ 决策点</span></div>
  <ol class="flow">
    <li class="f-step"><div class="f-main"><span class="who w-auto">起点</span><b>需求停在 Meegle「Design Sync」或「UI/UX 设计」节点</b></div></li>
    <li class="f-dec"><div class="f-main"><b>PRD 有变化，或你点了「重新预审」？</b><span class="f-yes">是</span></div>
      <div class="f-branch"><span class="f-no">否</span>不动，工作日每 30 分钟再看一次</div></li>
    <li class="f-step"><div class="f-main"><span class="who w-auto">自动</span><b>预审</b><p>读 PRD → 判断类型 → 逐项检查、分档 → 页面分流 → 算截止日；私信你，更新预审详情、台账、周报</p></div>
      <div class="f-branch f-note">技术方案型 PRD：唯一的 P0 是「先补操作层说明」，补完再完整预审</div></li>
    <li class="f-dec"><div class="f-main"><b>这条需要设计吗？</b><span class="f-yes">需要</span></div>
      <div class="f-branch"><span class="f-no">不需要</span>点「标记不需要设计」，台账改「暂停」，以后不再预审；可恢复</div></li>
    <li class="f-dec"><div class="f-main"><b>有 P0 卡住页面吗？</b><span class="f-yes">有</span></div>
      <div class="f-branch"><span class="f-no">没有</span>直接到「开始出稿」</div>
      <div class="f-branch f-note">研发已开工时，P0 不再卡流程，只提示风险：不介入、轻介入页先做，深度介入页等过稿</div></li>
    <li class="f-step"><div class="f-main"><span class="who w-me">你</span><b>预览、改问题，点「发给产品」</b><p>发给产品的唯一入口，不确认就不会发；也可以「这次不发给产品」</p></div></li>
    <li class="f-dec"><div class="f-main"><span class="who w-pm">产品</span><b>产品答复了吗？</b><span class="f-yes">答了</span></div>
      <div class="f-branch"><span class="f-no">没答</span>超过 2 天「催一下」；旧方式发的先「重新发给产品」；还想问就「再问一句」</div>
      <div class="f-branch f-note">等的同时，没被 P0 卡住的页面可以「先出不卡的 N 页」</div></li>
    <li class="f-ai-head"><div class="ai-head"><b>AI 出稿</b><span>你只选页面、做判断，稿子由 AI 出</span><button type="button" class="ai-more" data-tab="ai">看 AI 出稿怎么做 →</button></div></li>
    <li class="f-step f-ai"><div class="f-main"><span class="who w-me">你</span><b>选页面，开始出稿</b><p>「一键出稿」按默认勾选，或去 Slack 自己勾；产品答复解锁的页面会带上答复</p></div>
      <div class="f-branch f-note">手动让 AI 出的稿：⋯「关联已有的稿子」，从下一步接上</div></li>
    <li class="f-step f-ai f-ai-core"><div class="f-main"><span class="who w-ai">出稿助手</span><b>AI 出稿</b>
      <ol class="ai-chain"><li>领任务</li><li>读预审报告</li><li>画布出稿</li><li>排版自查</li><li>截图</li><li>分享页</li></ol>
      <p>每 10 分钟看一次，有几个出几个；深度介入页出 2～3 版不同结构对比；出完私信你截图和分享页</p></div>
      <div class="f-branch"><span class="f-no">失败</span>点「重试」重新排队</div></li>
    <li class="f-dec f-ai f-ai-last"><div class="f-main"><span class="who w-me">你</span><b>快审能过吗？</b><span class="f-yes">过</span></div>
      <div class="f-branch"><span class="f-no">不过</span><span class="f-loop">↺ 重出</span>写一句意见，回到 AI 出稿，在同一张画布上改结构</div></li>
    <li class="f-step f-end"><div class="f-main"><span class="who w-me">你 · 产品 · 研发</span><b>三方过稿 → 已完成</b><p>快审通过台账改「待过稿」并记进周报；不需要过稿可以直接标记「已完成」</p></div></li>
  </ol>
</section>

<section class="fl-pane" data-pane="ai" hidden>
  <div class="ai-hero">
    <p class="ai-kicker">AI 出稿</p>
    <h3>设计的活从「画」变成「选」和「判断」</h3>
    <p>你选这次出哪些页、写一句补充；出稿助手按预审报告在 Claude Design 画布里出稿、自查排版、截图、做分享页；你看截图快审，不满意写一句意见让它重出。</p>
  </div>

  <h4 class="ai-h">从哪里开始</h4>
  <div class="ai-entries">
    <div><b>一键出稿</b><p>按默认勾选：能出的都出，不介入页不出，深度介入页出 2～3 版对比</p><span>看板 · 轮到你</span></div>
    <div><b>自己勾选</b><p>在页面清单里挑页、定对比版数，写补充说明</p><span>Slack · 开始出稿</span></div>
    <div><b>按答复出稿</b><p>产品答复后，被 P0 卡住的页面解锁，只出这些页，答复带给 AI</p><span>Slack · 产品答复了</span></div>
    <div><b>先出不卡的页</b><p>等产品时，没被 P0 卡住的页面先出</p><span>看板 · 等产品回复 ⋯</span></div>
    <div><b>关联已有的稿子</b><p>手动让 AI 出的稿挂到需求上，之后照常快审、重出</p><span>看板 · ⋯</span></div>
  </div>

  <h4 class="ai-h">AI 怎么出</h4>
  <ol class="ai-steps">
    <li><b>领任务</b><p>每 10 分钟看一次，队列里有几个就接着出几个</p></li>
    <li><b>读预审报告</b><p>需求速览、P0 结论、每页出稿说明、默认假设；有答复按答复出</p></li>
    <li><b>出稿</b><p>后台页在 Claude Design 里用 设计系统 真组件出可交互的稿，导出传 分享平台；APP 页出到 Figma；深度介入页出 2～3 版结构不同的方向</p></li>
    <li><b>排版自查</b><p>导出后每个状态截一遍图自查，最多修两轮，没过如实写</p></li>
    <li><b>截图</b><p>2～4 张最能说明设计的状态，深度介入每个方向一张</p></li>
    <li><b>分享页</b><p>截图、每页要点、方向对比、假设，传分享平台，团队内有链接就能看</p></li>
  </ol>

  <h4 class="ai-h">你做什么</h4>
  <div class="ai-you">
    <div><b>快审通过</b><p>台账改「待过稿」，记进周报</p></div>
    <div><b>重出</b><p>写一句意见，AI 按意见改结构，不在原稿上修补</p></div>
    <div><b>打开预览</b><p>分享页直接转给产品、研发</p></div>
    <div><b>生成分享页</b><p>手动出的稿没有分享页时，让 AI 补一份</p></div>
  </div>

  <h4 class="ai-h">它不会做的</h4>
  <ul class="ai-guard">
    <li>不改主分支、不 push、不开 PR、不合并</li>
    <li>不碰你设计系统仓库主目录里没提交的改动</li>
    <li>不改组件库和业务代码，只在原型目录里加东西</li>
    <li>不发消息、不改 Meegle 和飞书文档，结果交给机器人私信你</li>
    <li>分享页只给团队内有链接的人看</li>
  </ul>
</section>

<section class="fl-pane" data-pane="triage" hidden>
  <p class="fl-lead">预审把每个页面按「覆盖度 × 重要度」落进四格，格子决定设计介入多深、截止日是哪天。</p>
  <div class="tri">
    <div class="tri-corner"></div>
    <div class="tri-col">全部覆盖</div>
    <div class="tri-col">有缺口</div>
    <div class="tri-row">重要度<br><b>高</b></div>
    <div class="tri-cell c-light"><b>设计轻介入</b><p>研发按设计系统出，设计快速审</p><span>截止：设计快速审 S</span></div>
    <div class="tri-cell c-deep"><b>设计深度介入</b><p>出 2～3 版不同结构对比，再挑一版细化</p><span>截止：P0 清零 S−5 · 出稿 S−3 · 三方过稿 S−1</span></div>
    <div class="tri-row">重要度<br><b>低</b></div>
    <div class="tri-cell c-none"><b>设计不介入</b><p>研发可以自己出，一键出稿默认不勾</p><span>截止：出稿并过机器检查 S</span></div>
    <div class="tri-cell c-down"><b>设计降级处理</b><p>用现有模式顶上，缺口记进回流待办</p><span>截止：出稿并过机器检查 S</span></div>
  </div>
  <div class="tri-defs">
    <div><h4>覆盖度</h4><p>出稿说明前 5 项（页面原型、楼层图、表单宿主、主操作、主要组件）都能在设计系统找到答案，「新模式」为无，也没有新增页面或跨页流程 → <b>全部覆盖</b>；否则 <b>有缺口</b>。拿不准标「待设计判断」。</p></div>
    <div><h4>重要度</h4><p>命中任一条就是 <b>高</b>：不可逆或高风险操作（写账、资金、审批、删除、批量）；客户能看到结果；高频核心任务；首页、看板等入口级页面。拿不准取高，一律标「待产品确认」。</p></div>
    <div><h4>S 是什么</h4><p>研发开工日：前端研发节点有计划或实际开始时间就取它，没有才按迭代推算。深度介入的截止日已过时，三选一：降级处理 / 拆到下个迭代 / 其余页面先开工。</p></div>
  </div>
</section>

<section class="fl-pane" data-pane="grade" hidden>
  <p class="fl-lead">每个缺口只问一个问题：<b>这个决定换一个答案，设计稿的结构要不要改？</b>结构指页面有没有、怎么分、字段有没有、流程怎么走。</p>
  <div class="grade">
    <div class="g-row g-p0"><span class="g-tag">P0</span><div><b>不定就画不出稿，或画了要推翻结构</b><p>页面有无、本期做哪些页、直接生效还是审批、字段有无（含合规上能否存储或展示）、流程走向、口径矛盾</p></div><span class="g-do">退回产品补齐，补完之前不出稿</span></div>
    <div class="g-row g-p1"><span class="g-tag">P1</span><div><b>影响默认行为或细节交互，结构不变</b><p>状态可选项、前置条件；设计能按合理假设出稿的，写明「默认假设」</p></div><span class="g-do">出稿和审稿时一起定</span></div>
    <div class="g-row g-p2"><span class="g-tag">P2</span><div><b>细节体验，上线后可以迭代</b><p>文案、导出、跨页跳转</p></div><span class="g-do">记下来，后续迭代</span></div>
    <div class="g-row g-dev"><span class="g-tag">研发待定</span><div><b>不影响设计稿</b><p>数据来源、接口链路、权限点配置、后端判定口径、科目或映射规则</p></div><span class="g-do">设计按 PRD 的字段画，不确定的展示先留位置</span></div>
  </div>
  <ul class="g-rules">
    <li>有合理默认值的不算 P0：设计能按一个假设出稿、产品换答案也不用推翻结构，归 P1。</li>
    <li>原型里已经做出的交互选择算默认答案。</li>
    <li>PRD 两处说法矛盾归 P0（附设计建议）；只是没写归 P1，由设计在稿里给方案。</li>
    <li>选项来源没写：控件形态不变归研发待定；连单选、多选都定不了归 P0。</li>
    <li>同时符合多档取最高档；结构问题和研发问题混在一起时拆成两条。</li>
  </ul>
</section>`;

// ---- 渲染 ----
const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

const LANES: { key: Lane; title: string; hint: string }[] = [
  { key: "me", title: "轮到你", hint: "等你点一下才能往下走" },
  { key: "pm", title: "等产品回复", hint: "超过 2 天变黄，4 天变红，该催了" },
  { key: "ai", title: "AI 出稿中", hint: "出稿助手在干活，不用管" },
  { key: "done", title: "待过稿 · 已完成", hint: "快审通过之后" },
];

/** 每个操作会做什么，悬停时显示 */
const TIPS: Record<string, string> = {
  approve: "快审通过：台账改「待过稿」并记进周报，Slack 里的出稿消息同步更新",
  approve_done: "跳过过稿：台账直接改「已完成」并记进周报",
  retry: "按原来的页面重新排队出稿，出稿助手 10 分钟内领取",
  cancel: "出稿助手领走之前撤回这次出稿任务",
  force: "30 分钟内用最新的提示词和规则重跑预审，结果私信给你。只对还停在 Design Sync 或 UI/UX 设计的需求有效",
  nodesign: "台账改「暂停」并记进周报，定时任务以后跳过它；可以在页面底部恢复",
  undesign: "恢复为需要设计，台账按 P0 情况改回「等产品答复」或「可出稿」",
  mute: "以后这条的预审结果不再私信你，台账照常更新；可以恢复",
  unmute: "恢复这条需求的预审私信",
  share: "让出稿助手按稿子现在的样子截图，做分享页和可操作 demo 传到分享平台（团队内有链接就能看），不改稿子；画布稿链接不变",
  nudge: "先预览机器人写好的提醒（哪天发的、哪几处没答、答复入口），可以改，确认后才私信产品",
  redo: "写一句意见，出稿助手在原分支上按意见改结构重出",
  passreview: "三方过稿过了：台账改「已完成」并记进周报；可以顺手在 Meegle 完成「UI/UX 设计」节点（默认不勾）",
  changes: "过稿会上提了修改：写下意见，出稿助手接着改，改完回到「待快审」",
  sharereview: "把分享页私信给产品、研发约过稿：默认发给这条的产品，可以加人，消息可以改，确认后才发",
  draft: "先列出这次要出哪几页、哪些不出，确认后才排队；出稿助手 10 分钟内领取",
  setsched: "给这条定一个设计排期（开始、结束日期），默认按建议排期填好；可以同时填进 Meegle「UI/UX 设计」排期",
  handoff: "转给别的设计师接手：私信 TA 交接信息（可改），可以同时把 Meegle 的 UI & UX 换成 TA；确认后才做",
  unhandoff: "收回到你的看板；Meegle 上的角色不会自动改回来",
  sched_review_ack: "记下这次看过了下个迭代的排期；之后有新需求、往后排进来、重出、请假、冲突这些新情况会再提醒",
  meegle_schedule: "把建议的设计期填进 Meegle「UI/UX 设计」排期，确认后后台写，写好 Slack 告诉你；不发评论",
  meegle_schedule_all: "把赶得上截止的需求的建议设计期一次填进 Meegle，确认后后台写；不发评论",
  sendpm: "先预览预审准备好的问题，每条都能改、能加选项、能删掉不问；点「发给」才私信产品，产品点「逐条回复」就能答",
  decline_pm: "这次的问题先不问产品，之后 PRD 有变化会重新预审",
  resend: "这条是旧方式发的，产品只收到文档链接、没有答复表单。补发一份带「逐条回复」表单的，先预览可改；产品答完自动回填文档和台账",
  link: "把手动让 AI 出的稿挂到这条需求上，之后能在这里快审、重出",
  linkdone: "写一句出了什么，卡片进「待快审」，Slack 收到出稿完成消息",
  postpone: "这个迭代排不下：估一个设计排期，在 Meegle 评论说明并填进「UI/UX 设计」排期，确认后才写",
  unpostpone: "恢复到本迭代处理；Meegle 上的评论和排期不会自动撤回",
};
const LINK_TIPS: Record<string, string> = {
  预审详情: "飞书：完整预审报告（P0/P1/P2、页面分流、排期）",
  产品版: "飞书：发给产品看的版本，问题和选项都在里面",
  PRD: "产品写的 PRD 原文",
  Meegle: "Meegle 里的需求页",
};
/** 在稿子的 worktree 里开一个新的 Claude 对话（Claude 应用的 claude://code/new，输入框预填一句开场白） */
function claudeBtn(d: DraftEntry): Btn[] {
  const canvas = d.result?.canvas_url ?? d.job.canvas_url;
  if (canvas) return [{ label: "在 Claude Design 里调", href: canvas, tip: "打开这份稿子的 Claude Design 画布（设计系统真组件），直接改或留评论让 Claude 改；改完在 ⋯ 里点「画布改完了，重新导出分享页」，链接不变" }];
  const wt = d.result?.worktree ?? d.job.worktree;
  if (!wt || !existsSync(wt)) return [];
  const q = `我想调一下「${d.job.req_name}」的设计：`;
  return [{ label: "在 Claude 里调", href: `claude://code/new?folder=${encodeURIComponent(wt)}&q=${encodeURIComponent(q)}` }];
}

function tipOf(b: Btn): string {
  if (b.tip) return b.tip;
  const k = b.act ?? b.dialog;
  if (k && TIPS[k]) return TIPS[k];
  if (b.href?.startsWith("/go")) {
    if (b.label.includes("发给产品")) return "跳到 Slack 里这条需求的预审消息，在那里预览、改问题，点「发给产品」才会发出";
    if (b.label.includes("按答复")) return "跳到 Slack 里产品的答复消息，点「按答复出稿」自己勾页面";
    if (b.label.includes("出稿") || b.label.includes("勾选")) return "跳到 Slack 里这条需求的预审消息，点「开始出稿」自己勾要出的页面和对比版数";
    return "在 Slack 里打开这条需求对应的消息";
  }
  if (b.href && b.label === "打开预览") return "打开分享页或预览，可以直接转给产品、研发";
  if (b.href?.startsWith("claude:")) return "在这份稿子的文件夹里开一个新的 Claude 对话，一句一句说怎么改，它当场改；它已经读过需求、预审报告和产品答复。调满意了说「更新 demo 和分享页」";
  return "";
}

/** ⋯ 菜单按用途分组：稿子 / 产品 / 排期与分工 / 需求 / 去别处看 */
const MENU_GROUPS = ["稿子", "产品", "排期与分工", "需求", "去别处看"] as const;
function menuGroup(b: Btn): number {
  if (b.href) return b.href.startsWith("claude:") ? 0 : 4;
  if (b.dialog && ["draft", "redo", "link", "linkdone", "passreview", "changes"].includes(b.dialog)) return 0;
  if (b.act && ["cancel", "share", "approve", "approve_done", "retry", "redo", "link", "link_done", "draft"].includes(b.act)) return 0;
  if (b.dialog && ["answer", "nudge", "resend", "sendpm", "sharereview"].includes(b.dialog)) return 1;
  if (b.act === "decline_pm") return 1;
  if (b.dialog && ["setsched", "postpone", "handoff"].includes(b.dialog)) return 2;
  return 3;
}
function menuHtml(items: Btn[], inMenu: boolean): string {
  const groups = MENU_GROUPS.map((name, i) => ({ name, items: items.filter((b) => menuGroup(b) === i) })).filter((g) => g.items.length);
  if (groups.length < 2) return items.map((b) => btnHtml(b, inMenu)).join("");
  return groups
    .map((g) => `<div class="m-group" role="group" aria-label="${g.name}"><p class="m-head">${g.name}</p>${g.items.map((b) => btnHtml(b, inMenu)).join("")}</div>`)
    .join("");
}
function btnHtml(b: Btn, inMenu = false): string {
  const cls = inMenu ? "item" : `btn${b.primary ? " primary" : ""}`;
  const tip = tipOf(b);
  const tipAttr = tip ? ` data-tip="${esc(tip)}"` : "";
  if (b.href) {
    const ext = !b.href.startsWith("/");
    if (b.href.startsWith("claude:")) return `<a class="${cls}" href="${esc(b.href)}"${tipAttr}>${esc(b.label)}</a>`;
    return `<a class="${cls}" href="${esc(b.href)}" target="_blank" rel="noreferrer"${tipAttr}>${esc(b.label)}${b.href.startsWith("/go") || ext ? '<span class="ext">↗</span>' : ""}</a>`;
  }
  const data = [
    b.act ? `data-act="${esc(b.act)}"` : "",
    b.dialog ? `data-dialog="${esc(b.dialog)}"` : "",
    b.arg ? `data-arg="${esc(b.arg)}"` : "",
    b.confirm ? `data-confirm="${esc(b.confirm)}"` : "",
    b.note ? `data-note="${esc(b.note)}"` : "",
  ].join(" ");
  return `<button type="button" class="${cls}${b.spin ? " is-spin" : ""}" ${data}${tipAttr}${b.disabled ? ' aria-disabled="true"' : ""}>${b.spin ? '<i class="spin" aria-hidden="true"></i>' : ""}${esc(b.label)}</button>`;
}

/** 这条需求最近 3 次重出意见（新的在上），给「重出」弹框参考，免得同一句话说两遍 */
function pastFeedback(s: State, wid: string): string | undefined {
  const fb = Object.values(s.drafts ?? {})
    .filter((x) => x.job.work_item_id === wid && x.job.feedback?.trim())
    .sort((a, b) => (b.job.created_at ?? "").localeCompare(a.job.created_at ?? ""))
    .slice(0, 3)
    .map((x) => `${x.job.created_at ? md(new Date(Date.parse(x.job.created_at) + 8 * 3600e3).toISOString().slice(0, 10)) : ""} ${x.job.feedback!.replace(/\s+/g, " ").slice(0, 80)}`);
  return fb.length ? fb.join("\n") : undefined;
}

const relDay = (d: number) => (d < 0 ? `已过 ${-d} 天` : d === 0 ? "今天" : `剩 ${d} 天`);
const markCls = (d: number) => (d < 0 ? "past" : d === 0 ? "today" : d <= 3 ? "soon" : "");
/** 深度介入有 P0 清零 / 出稿 / 过稿 就只看这三个，否则看快速审、出稿并过检查 */
function keyMarks(sc: Sched) {
  const deep = sc.marks.filter((m) => ["P0 清零", "出稿", "过稿"].includes(m.label));
  return deep.length ? deep : sc.marks;
}
/** 小卡上只放最要紧的一个截止日：最近一个还没到的；都过了就是最后一个 */
function keyChip(c: Card): string {
  const sc = c.sched;
  if (!sc || c.lane === "parked" || c.lane === "done") return "";
  const marks = keyMarks(sc);
  const upcoming = marks.filter((m) => dayDiff(m.date) >= 0).sort((a, b) => a.date.localeCompare(b.date))[0];
  const key = upcoming ?? [...marks].sort((a, b) => a.date.localeCompare(b.date)).pop();
  if (!key) return sc.start ? `<span class="mk" data-tip="研发开工日">开工 ${esc(md(sc.start))}</span>` : "";
  const d = dayDiff(key.date);
  const all = [sc.start ? `开工 ${md(sc.start)}` : "", ...marks.map((m) => `${m.label} ${md(m.date)}（${relDay(dayDiff(m.date))}）`)].filter(Boolean).join("；");
  return `<span class="mk ${markCls(d)}" data-tip="${esc(all)}">${esc(key.label)} ${esc(md(key.date))} · ${esc(relDay(d))}</span>`;
}
/** 出稿中的计时：12 分 03 秒 / 1 小时 05 分 / 2 天 */
function clock(since: Date): string {
  const sec = Math.max(0, Math.floor((Date.now() - since.getTime()) / 1000));
  if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${String(sec % 60).padStart(2, "0")} 秒`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} 小时 ${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")} 分`;
  return `${Math.floor(sec / 86400)} 天`;
}
/** 列和卡片的图标：只有 AI 出稿用星星，其余按含义 */
const ICONS: Record<string, string> = {
  me: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5c.6-3.9 3.7-6 7.5-6s6.9 2.1 7.5 6"/>',
  pm: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2.5 21.5Z"/><path d="M8 12h.01M12 12h.01M16 12h.01" stroke-width="2.6"/>',
  ai: '<path d="M12 3c.8 5.6 3.4 8.2 9 9-5.6.8-8.2 3.4-9 9-.8-5.6-3.4-8.2-9-9 5.6-.8 8.2-3.4 9-9Z" fill="currentColor" stroke="none"/>',
  done: '<circle cx="12" cy="12" r="9.5"/><path d="m8.5 12.2 2.4 2.4 4.8-5"/>',
  parked: '<circle cx="12" cy="12" r="9.5"/><path d="M8 12h8"/>',
};
const laneIcon = (lane: string, cls: string) =>
  `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[lane] ?? ICONS.me}</svg>`;
/** 卡片上的短状态；全称放悬停和详情里 */
const SHORT: [RegExp, string][] = [
  [/待快审/, "待快审"],
  [/待你确认后发产品|待发给产品/, "待发产品"],
  [/可以出稿/, "可出稿"],
  [/^等产品回复/, "等答复"],
  [/按意见重出/, "重出中"],
  [/排队等出稿/, "排队中"],
];
const shortStatus = (t: string) => SHORT.find(([re]) => re.test(t))?.[1] ?? t;
function pillHtml(c: Card, short = false): string {
  const icon =
    c.busy === "running" ? '<i class="spin" aria-hidden="true"></i>'
    : c.busy === "queued" ? '<i class="pulse" aria-hidden="true"></i>'
    : c.tone === "danger" && c.lane === "me" ? '<i class="ico-bang" aria-hidden="true">!</i>'
    : c.lane === "done" ? '<i class="ico-dot" aria-hidden="true"></i>'
    : c.late ? '<i class="ico-late" aria-hidden="true">▲</i>'
    : "";
  let time = "";
  if (c.since) {
    time = c.busy === "running"
      ? `<span class="t" data-live="${c.since.toISOString()}">${esc(clock(c.since))}</span>`
      : `<span class="t" data-tip="${esc(hm(c.since))} 起">${esc(ago(c.since))}${c.lane === "done" ? "前" : ""}</span>`;
  }
  const label = short ? shortStatus(c.status) : c.status;
  const tip = short && label !== c.status ? ` data-tip="${esc(c.status)}"` : "";
  return `<span class="pill"${tip}>${icon}<span>${esc(label)}</span>${time ? `<span class="sep">·</span>${time}` : ""}</span>`;
}
const CELL_LABEL: Record<CellKey, string> = { deep: "深度介入", down: "降级处理", light: "轻介入", none: "不介入" };
/** 需求类型：按页面分流里最重的那一格 */
function triageKey(c?: Cells): CellKey | undefined {
  if (!c?.known) return undefined;
  return c.deep ? "deep" : c.down ? "down" : c.light ? "light" : "none";
}
function triageText(c: Cells): string {
  const total = c.deep + c.down + c.light + c.none;
  const parts = (["deep", "down", "light", "none"] as CellKey[]).filter((k) => c[k]).map((k) => `${CELL_LABEL[k]} ${c[k]} 页`);
  return `${parts.join("、")}（共 ${total} 页）`;
}
function triageTag(c: Card, cls = "c-tri"): string {
  if (!c.cells || ["parked"].includes(c.lane)) return "";
  const k = triageKey(c.cells);
  if (!k) return `<span class="${cls} tri-none-yet" data-tip="还没有页面分流：技术方案型 PRD 要先补操作层说明，或者还没预审">待分流</span>`;
  return `<span class="${cls} tri-${k}" data-tip="${esc(`页面分流：${triageText(c.cells)}。需求按最重的那一格算`)}">${CELL_LABEL[k]}</span>`;
}
/** Meegle 节点名（英文）→ 中文，没收录的照原样 */
const NODE_CN: Record<string, string> = {
  "R&D delivery": "研发交付", "Canary rollout": "灰度发布", "Project retrospective": "项目复盘", "Project kickoff": "项目立项",
  "Design Sync": "设计同步", "UI/UX Design": "UI/UX 设计", "Design Acceptance": "设计验收",
  "Technical Solution Confirmation": "技术方案确认", "PRD Delivery": "PRD 产出", "PRD Quality Review": "PRD 质量评审",
  "Formal Requirements Review": "需求正式评审", "Server Development": "服务端开发", "Server Testing": "服务端测试",
  "Server Release": "服务端发布", "Admin Frontend Schedule": "后台前端排期", "Admin Frontend Development": "后台前端开发",
  "Web Schedule": "Web 排期", "FE Testing": "前端测试", "FE Release": "前端发布", "Client Testing": "客户端测试", "End": "结束",
};
const nodeCn = (n: string) => NODE_CN[n] ?? n;
/** 设计相关的节点优先显示 */
const DESIGN_NODES = ["UI/UX Design", "Design Sync", "Design Acceptance"];
function farTag(c: Card): string {
  const f = c.far;
  if (!f) return "";
  const tip = `设计 ${md(f.design_start)} 开始，离现在还远：PRD 再改不逐次重审、不私信，${md(f.wake_on)} 自动重审一次并提醒你${f.prdChanged ? `。${md(f.prdChanged.slice(0, 10))} PRD 改过，到时会按最新版审` : ""}`;
  return `<span class="c-node c-far" data-tip="${esc(tip)}">远期 · ${esc(md(f.wake_on))} 重审${f.prdChanged ? "<em>PRD 有更新</em>" : ""}</span>`;
}
function nodeTag(c: Card): string {
  if (!c.nodes?.length || c.lane === "parked") return "";
  const sorted = [...c.nodes].sort((a, b) => Number(DESIGN_NODES.includes(b.name)) - Number(DESIGN_NODES.includes(a.name)));
  const first = sorted[0];
  const all = sorted.map((n) => `${nodeCn(n.name)}${n.since ? `（${md(n.since.slice(0, 10))} 起）` : ""}`).join("、");
  const at = c.nodesAt ? ` · ${hm(new Date(c.nodesAt))} 更新` : "";
  return `<span class="c-node${DESIGN_NODES.includes(first.name) ? " is-design" : ""}" data-tip="${esc(`Meegle 当前节点：${all}${at}`)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5" cy="12" r="2.2"/><circle cx="19" cy="12" r="2.2"/><path d="M7.2 12h9.6"/></svg>${esc(nodeCn(first.name))}${sorted.length > 1 ? `<em>+${sorted.length - 1}</em>` : ""}</span>`;
}
const SCHED_MEEGLE: Record<string, string> = { queued: "正在填进 Meegle", done: "已填进 Meegle", failed: "Meegle 没填上", local: "只记在看板上，没写 Meegle" };
function mySchedTag(c: Card): string {
  const m = c.mySched;
  if (!m) return "";
  const clash = conflictText(c);
  return `<span class="c-sched m-${m.meegle}${clash ? " is-clash" : ""}" data-tip="${esc(`${clash ? `排期冲突：${clash}。` : ""}设计排期 ${m.start} ～ ${m.end}（${m.days} 个工作日）· ${SCHED_MEEGLE[m.meegle]}${m.meegle_error ? `：${m.meegle_error}` : ""}`)}">${m.meegle === "queued" ? '<i class="spin" aria-hidden="true"></i>' : ""}${clash ? '<i class="ico-late" aria-hidden="true">▲</i>' : ""}排期 ${esc(m.start === m.end ? md(m.start) : `${md(m.start)}～${md(m.end)}`)}</span>`;
}
/** 附件卡片：缩略图 + 「AI 设计稿」+ 页数、更新时间、在哪看；点开分享页，没有分享页就看截图 */
function attachHtml(c: Card): string {
  const a = c.attach;
  if (!a) return "";
  const thumb = a.shots && !MASK
    ? `<img loading="lazy" src="/shot?j=${encodeURIComponent(a.job)}&i=0" alt="">`
    : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 9h17M8 13h5M8 16h8"/></svg>`;
  const meta = [a.pages ? `${a.pages} 页` : "", a.at ? `${ago(a.at) === "刚刚" ? "刚刚" : `${ago(a.at)}前`}更新` : "", a.where].filter(Boolean).join(" · ");
  const inner = `<span class="at-thumb">${thumb}</span><span class="at-main"><b>AI 设计稿</b><span>${esc(meta)}</span></span><span class="at-go" aria-hidden="true">${a.url ? "↗" : "⤢"}</span>`;
  if (a.url) return `<a class="c-attach" href="${esc(a.url)}" target="_blank" rel="noreferrer" data-tip="打开${esc(a.where)}，可以直接转给产品、研发">${inner}</a>`;
  if (a.shots) return `<button type="button" class="c-attach" data-shot="${esc(a.job)}" data-i="0" data-n="${a.shots}" data-tip="还没有分享页，先看截图（共 ${a.shots} 张）">${inner}</button>`;
  return `<span class="c-attach is-static">${inner}</span>`;
}
function iterTag(c: Card): string {
  if (!c.sched || c.lane === "parked") return "";
  return c.sched.iteration
    ? `<span class="iter-tag">${esc(md(c.sched.iteration))} 迭代</span>`
    : `<span class="iter-tag none">未定迭代</span>`;
}
function waitHtml(c: Card): string {
  return c.since
    ? `<span class="wait" data-tip="${esc(hm(c.since))} 起">${c.lane === "done" ? "" : "已 "}${esc(ago(c.since))}${c.lane === "done" ? "前" : ""}</span>`
    : "";
}
function shotBtn(c: Card, i: number, extra = ""): string {
  const sh = c.shots!;
  if (MASK) return `<span class="shot ph" aria-hidden="true">${extra}</span>`;
  return `<button type="button" class="shot" data-shot="${esc(sh.job)}" data-i="${i}" data-n="${sh.n}" data-tip="点开看大图（共 ${sh.n} 张）" aria-label="看第 ${i + 1} 张截图"><img loading="lazy" src="/shot?j=${encodeURIComponent(sh.job)}&i=${i}" alt="">${extra}</button>`;
}

/** 详情里的决策记录：谁定了什么、从哪来的（timeline.ts）；★ 是结论，其余是过程 */
function timelineHtml(wid: string): string {
  const es = timeline(wid);
  if (!es.length) return "";
  return `<ul class="tl">${es
    .slice(0, 30)
    .map((e) => `<li class="${e.decision ? "tl-d" : ""}"><span class="tl-at">${esc(e.at.replace("T", " ").slice(5, 16).replace(/\//g, "-"))}</span><span class="tl-who">${esc(e.name ?? e.who)}</span><span class="tl-what">${esc(e.what)}</span><span class="tl-src">${esc(e.source)}</span></li>`)
    .join("")}</ul>`;
}

/** 小卡：标题、一句话、状态；点一下原地展开最近进展和操作，「查看详情」打开右侧大卡 */
function cardHtml(c: Card): string {
  const iter = c.sched && c.lane !== "parked"
    ? `<span class="c-iter${c.sched.iteration ? "" : " none"}" data-tip="${esc(c.sched.iteration ? `迭代 ${c.sched.iteration}` : "还没排迭代")}">${esc(c.sched.iteration ? md(c.sched.iteration) : "未定")}</span>`
    : "";
  const shots = c.shots
    ? `<div class="c-shots">${Array.from({ length: Math.min(c.shots.n, 4) }, (_, i) => shotBtn(c, i)).join("")}</div>`
    : "";
  const open = c.lane !== "done" ? c.p0.filter((p) => !p.answer) : [];
  const done = c.lane !== "done" ? c.p0.filter((p) => p.answer) : [];
  const p0 = open.length || done.length
    ? `<ul class="p0">${[...open, ...done].slice(0, 5).map((p) => `<li class="${p.answer ? "answered" : ""}"><span>${esc(p.short)}</span>${p.answer ? `<em>${esc(p.answer)}</em>` : ""}</li>`).join("")}</ul>`
    : "";
  const log = c.events.length
    ? `<div class="c-log"><p>最近进展</p><ul>${c.events
        .slice(0, 4)
        .reverse()
        .map((e) => {
          const t = ago(e.at);
          return `<li><span>${esc(e.text)}</span><time data-tip="${esc(hm(e.at))}">${esc(t === "刚刚" ? t : `${t}前`)}</time></li>`;
        })
        .join("")}</ul></div>`
    : "";
  // 按钮一行放得下：主按钮 + 最多一个次按钮（没有主按钮时两个），「打开预览」变成右下角的小链接，其余收进 ⋯
  const pri = c.acts.filter((b) => b.primary);
  const preview = c.acts.find((b) => b.href && b.label === "打开预览");
  const rest = c.acts.filter((b) => !b.primary && b !== preview);
  const keep = pri.length ? 1 : 2;
  const sec = rest.slice(0, keep);
  const menuItems = [...rest.slice(keep), ...c.menu];
  const menu = menuItems.length
    ? `<details class="more"><summary aria-label="更多操作" data-tip="更多操作">⋯</summary><div class="menu">${menuHtml(menuItems, true)}</div></details>`
    : "";
  const previewLink = preview?.href && !c.attach
    ? `<a class="c-link" href="${esc(preview.href)}" target="_blank" rel="noreferrer" data-tip="${esc(tipOf(preview))}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12c1-2.5 5-7 10-7s9 4.5 10 7c-1 2.5-5 7-10 7S3 14.5 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>打开预览<span class="ext">↗</span></a>`
    : "";
  // 轮到你、等产品的卡：按钮一直露在外面；AI 出稿中、已完成的收在展开里
  const mine = (c.lane === "me" || c.lane === "pm" || (c.lane === "done" && c.status !== "已完成")) && (c.acts.length > 0 || c.menu.length > 0);
  // 有按钮的卡不再显示状态标签：按钮已经说明了状态，全称在详情里
  const acts = `<div class="c-acts"><span class="c-sp"></span>${menu}${sec.map((b) => btnHtml(b)).join("")}${pri.map((b) => btnHtml(b)).join("")}</div>`;
  const extra = c.extra.map((x) => `<p class="extra">${esc(x)}</p>`).join("");
  const hint = c.hint && c.desc !== c.hint ? `<p class="c-hint">${esc(c.hint)}</p>` : "";
  return `<article data-iter="${esc(c.sched?.iteration ?? "none")}" class="card t-${c.tone}${c.busy === "running" ? " is-running" : ""}" data-id="${esc(c.id)}" tabindex="0" aria-expanded="false" aria-label="${esc(c.name)}">
  <div class="c-top">${laneIcon(c.lane, "c-ico")}<h3${c.name.length > 36 || c.one ? ` data-tip="${esc([c.name.length > 36 ? c.name : "", c.one ?? ""].filter(Boolean).join("　—　"))}"` : ""}>${esc(c.name)}</h3></div>
  ${triageTag(c) || iter || nodeTag(c) || c.far ? `<div class="c-tags">${triageTag(c)}${iter}${farTag(c)}${nodeTag(c)}</div>` : ""}
  ${c.desc ? `<p class="c-desc">${esc(c.desc)}</p>` : ""}
  ${c.todo?.length ? `<p class="c-todo" data-tip="${esc(c.todo.join("\n"))}">要你处理 ${c.todo.length}</p>` : ""}
  ${attachHtml(c)}
  ${mine
    ? keyChip(c) || previewLink || mySchedTag(c) ? `<div class="c-foot is-meta"><span class="c-meta">${keyChip(c)}${mySchedTag(c)}${previewLink}</span></div>` : ""
    : `<div class="c-foot">${pillHtml(c, true)}<span class="c-meta">${keyChip(c)}${mySchedTag(c)}${previewLink}</span></div>`}
  <div class="c-more"><div class="c-more-in">
    ${shots}${extra}${p0}${log}${hint}<button type="button" class="c-detail" data-open-detail>查看全部详情 →</button>${mine ? "" : acts}
  </div></div>
  ${mine ? acts.replace('class="c-acts"', 'class="c-acts is-mine"') : ""}
  <template class="detail">${detailHtml(c)}</template>
</article>`;
}

function triageDetail(c: Card): string {
  const cl = c.cells;
  if (!cl) return "";
  if (!cl.known) return `<p class="d-hint">还没有页面分流：技术方案型 PRD 要先补操作层说明，或者还没预审。</p>`;
  const rows = (["deep", "down", "light", "none"] as CellKey[])
    .filter((k) => cl[k])
    .map((k) => {
      const names = cl.pages.filter((p) => p.key === k).map((p) => p.name).filter(Boolean);
      return `<li class="tri-${k}"><span class="d-tri-k">${CELL_LABEL[k]}<b>${cl[k]} 页</b></span><span class="d-tri-p">${names.length ? esc(names.join("、")) : ""}</span></li>`;
    })
    .join("");
  return `<p class="d-hint">需求按最重的那一格算：<b class="tri-${triageKey(cl)}-t">${CELL_LABEL[triageKey(cl)!]}</b></p><ul class="d-tri">${rows}</ul>`;
}
/** 大卡：点开小卡后右侧滑出，放全部信息和全部操作 */
/** 详情页「需求速览」：要解决什么、怎么解决、主流程、有哪些页面和设计重点；谁在用、难点、术语收进「更多」 */
function overviewHtml(c: Card): string {
  const ov = c.overview;
  const verdict = c.solution?.verdict ?? ov?.verdict;
  if (!ov && !verdict) return "";
  const get = (k: RegExp) => ov?.items.find((x) => k.test(x.k));
  const row = (label: string, it?: { v: string; sub: string[] }) =>
    it && (it.v || it.sub.length) ? `<tr><th>${esc(label)}</th><td>${esc(it.v)}${it.sub.length ? `<ul>${it.sub.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}</td></tr>` : "";
  const tone = !verdict ? "" : /最优/.test(verdict) ? "ok" : /存疑|不对/.test(verdict) ? "danger" : "warn";
  const sol = c.solution;
  const tip = sol ? [sol.problem && `真问题：${sol.problem}`, sol.why && `理由：${sol.why}`, sol.alternative && `替代解法：${sol.alternative}`].filter(Boolean).join("\n") : "";
  const main = [
    c.one ? "" : row("一句话", get(/一句话/)),
    row("要解决", get(/为什么/)),
    row("怎么解决", get(/核心思路|方案/)),
    row("主流程", get(/主流程/)),
    verdict ? `<tr><th>方案判断</th><td><span class="ov-verdict v-${tone}"${tip ? ` data-tip="${esc(tip)}"` : ""}>${esc(verdict)}</span>${sol?.alternative ? `<span class="ov-alt">${esc(sol.alternative)}</span>` : ""}</td></tr>` : "",
  ].join("");
  const t = ov?.table;
  const table = t
    ? `<table class="ov-pages"><thead><tr>${t[0].map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${t.slice(1).map((r) => `<tr>${r.map((x) => `<td>${esc(x)}</td>`).join("")}</tr>`).join("")}</tbody></table>`
    : "";
  const more = [row("谁在用", get(/谁在用/)), row("最难的", get(/最难/)), row("术语", get(/术语/))].join("");
  return `${main ? `<table class="d-table ov-main">${main}</table>` : ""}${table}${more ? `<details class="ov-more"><summary>谁在用 · 难点 · 术语</summary><table class="d-table ov-main">${more}</table></details>` : ""}`;
}

function detailHtml(c: Card): string {
  const sc = c.sched;
  const sec = (title: string, body: string) => (body ? `<section class="d-sec"><h4>${title}</h4>${body}</section>` : "");
  const meta = [c.project ? `<span class="d-proj">项目 ${esc(c.project.name)}</span>` : "", c.pm ? esc(c.pm.startsWith("产品") ? c.pm : `产品 ${c.pm}`) : "", c.nodes?.length ? `Meegle：${esc(c.nodes.map((n) => nodeCn(n.name)).join("、"))}` : "", c.prdType ? esc(c.prdType) : ""].filter(Boolean).join(" · ");
  const steps = `<ol class="d-steps">${STEPS.map((label, i) => `<li class="${i + 1 < c.step ? "done" : i + 1 === c.step ? "now" : ""}">${label}</li>`).join("")}</ol>`;
  // 本机预览命令属于稿子，不放在「现在」里挤按钮
  const preview = c.hint?.startsWith("本机预览：") ? c.hint.slice(5) : "";
  const hint = preview ? "" : c.hint;
  const now = [
    hint ? `<p class="d-hint">${esc(hint)}</p>` : "",
    c.next ? `<p class="d-mono">${esc(c.next)}</p>` : "",
    c.acts.length ? `<div class="acts">${c.acts.map((b) => btnHtml(b)).join("")}</div>` : "",
    c.menu.length ? `<div class="d-more">${menuHtml(c.menu, false)}</div>` : "",
  ].join("");
  const draft = [
    c.todo?.length ? `<p class="d-label">要你处理</p><ul class="d-todo">${c.todo.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : "",
    c.summary ? `<p>${esc(c.summary)}</p>` : "",
    c.checks?.length ? `<p class="checks">${c.checks.map((x) => `<span>${esc(x)}</span>`).join("")}</p>` : "",
    c.shots ? `<div class="d-shots">${Array.from({ length: c.shots.n }, (_, i) => shotBtn(c, i)).join("")}</div>` : "",
    preview ? `<p class="d-label">本机预览</p><p class="d-mono">${esc(preview)}</p>` : "",
  ].join("");
  const p0 = c.p0.length
    ? `<ul class="p0">${c.p0.map((p) => `<li class="${p.answer ? "answered" : ""}"><span>${esc(p.short)}</span>${p.answer ? `<em>${esc(p.answer)}</em>` : ""}</li>`).join("")}</ul>`
    : "";
  let sched = "";
  if (sc) {
    const rows = [
      `<tr><th>迭代</th><td>${sc.iteration ? esc(sc.iteration) : "未定"}</td></tr>`,
      sc.start ? `<tr><th>研发开工</th><td>${esc(sc.start)}</td></tr>` : "",
      ...keyMarks(sc).map((m) => {
        const d = dayDiff(m.date);
        return `<tr><th>${esc(m.label)}</th><td>${esc(m.date)} <span class="mk ${markCls(d)}">${esc(relDay(d))}</span></td></tr>`;
      }),
      sc.my?.start || sc.my?.end ? `<tr><th>我的排期</th><td>${esc([sc.my.start, sc.my.end].filter(Boolean).join(" ～ "))}</td></tr>` : "",
    ].join("");
    sched = `<table class="d-table">${rows}</table>`;
  }
  const links = c.links.length
    ? `<div class="d-links">${c.links.map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noreferrer"${LINK_TIPS[l.label] ? ` data-tip="${LINK_TIPS[l.label]}"` : ""}>${esc(l.label)}<span class="ext">↗</span></a>`).join("")}</div>`
    : "";
  return `<div class="t-${c.tone} d-wrap">
  <header class="d-head"><span class="tags">${iterTag(c)}${pillHtml(c)}</span>${waitHtml(c)}</header>
  <h2 class="d-title">${esc(c.name)}</h2>
  ${c.one ? `<p class="d-one">${esc(c.one)}</p>` : ""}
  ${meta ? `<p class="d-meta">${meta}</p>` : ""}
  ${steps}
  ${sec("现在", now)}
  ${c.extra.length ? sec("记录", c.extra.map((x) => `<p class="extra">${esc(x)}</p>`).join("")) : ""}
  ${MASK ? "" : sec("需求速览", overviewHtml(c))}
  ${sec("稿子", draft)}
  ${sec("页面分流", triageDetail(c))}
  ${sec(c.p0.some((p) => p.answer) ? "P0（绿点是产品已答）" : "P0：要先定的", p0)}
  ${sec("排期", sched)}
  ${MASK ? "" : sec("决策记录", timelineHtml(c.id))}
  ${sec("链接", links)}
</div>`;
}

// ---- 排期冲突：只看你定下的排期（卡片上设的、填进 Meegle 的、往后排的预估），不拦，只标出来 ----
type Win = { id: string; name: string; start: string; end: string };
function windowsOf(cards: Card[]): Win[] {
  const out: Win[] = [];
  for (const c of cards) {
    if (c.mySched && ["me", "pm", "ai"].includes(c.lane)) out.push({ id: c.id, name: c.name, start: c.mySched.start, end: c.mySched.end });
    else if (c.lane === "later" && c.postpone) out.push({ id: c.id, name: c.name, start: c.postpone.start, end: c.postpone.end });
  }
  return out;
}
/** 每天排了哪些需求（只算工作日，请假日照算，好看出冲突） */
let LOAD = new Map<string, Win[]>();
function computeConflicts(cards: Card[]) {
  const wins = windowsOf(cards);
  LOAD = new Map();
  for (const w of wins) for (let d = w.start; d <= w.end; d = shiftDay(d, 1)) if (!isWeekend(d)) (LOAD.get(d) ?? LOAD.set(d, []).get(d)!).push(w);
  for (const c of cards) {
    const w = wins.find((x) => x.id === c.id);
    if (!w) continue;
    const others = new Map<string, string[]>();
    let leave = 0;
    for (let d = w.start; d <= w.end; d = shiftDay(d, 1)) {
      if (isWeekend(d)) continue;
      if (LEAVE.has(d)) leave++;
      for (const o of LOAD.get(d) ?? []) if (o.id !== c.id) (others.get(o.name) ?? others.set(o.name, []).get(o.name)!).push(d);
    }
    const marks = c.sched && c.lane !== "later" ? keyMarks(c.sched) : [];
    const last = [...marks].sort((a, b) => a.date.localeCompare(b.date)).pop();
    const late = last && w.end > last.date ? Math.round((Date.parse(w.end) - Date.parse(last.date)) / 86_400_000) : 0;
    if (others.size || leave || late)
      c.conflict = { overlaps: [...others.entries()].map(([name, days]) => ({ name, days })), leave, late, deadlineLabel: last?.label };
  }
}
const rangeText = (days: string[]) => (days.length === 1 ? md(days[0]) : `${md(days[0])}～${md(days[days.length - 1])}`);
function conflictText(c: Card): string {
  const k = c.conflict;
  if (!k) return "";
  return [
    ...k.overlaps.map((o) => `和「${o.name}」重叠 ${rangeText(o.days)}（${o.days.length} 天）`),
    k.leave ? `中间有 ${k.leave} 天请假` : "",
    k.late ? `比${k.deadlineLabel ?? "截止"}晚 ${k.late} 天` : "",
  ].filter(Boolean).join("；");
}

function summary(cards: Card[]): string {
  const n = (l: Lane) => cards.filter((c) => c.lane === l).length;
  const pm = cards.filter((c) => c.lane === "pm");
  const longest = pm.reduce<Card | undefined>((a, c) => (!a || days(c.since) > days(a.since) ? c : a), undefined);
  const overdue = pm.filter((c) => days(c.since) >= 2).length;
  const parts = [
    `<b>${n("me")}</b> 件轮到你`,
    `<b>${pm.length}</b> 件在等产品${overdue ? `，<b class="warn">${overdue}</b> 件超过 2 天` : ""}`,
    `<b>${n("ai")}</b> 件 AI 在出稿`,
  ];
  const chase =
    longest && days(longest.since) >= 2
      ? `<p class="chase">最该催：${esc(longest.name)}（${esc(longest.pm ?? "产品")}，已等 ${esc(ago(longest.since))}）<button type="button" class="link" data-dialog="nudge" data-arg="${esc(longest.id)}" data-tip="${esc(TIPS.nudge)}">催一下</button></p>`
      : "";
  const t = todayYmd();
  const soon = (loadState().leaves ?? []).filter((l) => l.end >= t && l.start <= shiftDay(t, 14));
  const leave = soon.length
    ? `<span class="sum-leave" data-tip="排期会跳过请假的日子">${soon.map((l) => `${md(l.start)}${l.end !== l.start ? `～${md(l.end)}` : ""} ${l.start <= t ? "请假中" : "请假"}`).join("、")}</span>`
    : "";
  let nudge = "";
  try {
    const rv = reviewNudge();
    if (rv?.reasons.length) {
      const tip = rv.reasons.map((r) => `${r.text}${r.names.length && !MASK ? `：${r.names.join("、")}` : ""}`).join("\n");
      nudge = `<div class="rv-nudge"><span class="rv-t">▲ ${md(rv.iteration)} 迭代该看排期了</span><span class="rv-r" data-tip="${esc(`${tip}\n建议在开工前 ${REVIEW_AHEAD} 个工作日（${md(rv.reviewBy)}）之前排好`)}">${esc(rv.reasons.map((r) => r.text).join(" · "))}</span><a class="btn" href="#schedule">去排期</a><button type="button" class="btn" data-act="sched_review_ack" data-arg="${rv.iteration}" data-tip="记下这次看过了；之后有新情况再提醒">看过了</button></div>`;
    }
  } catch (err) {
    console.error("[review-nudge]", err);
  }
  const clashN = cards.filter((c) => c.conflict).length;
  const clash = clashN ? `<a class="sum-clash" href="#schedule" data-tip="${esc(cards.filter((c) => c.conflict).map((c) => `${c.name}：${conflictText(c)}`).join("\n"))}">▲ 排期冲突 ${clashN} 处</a>` : "";
  return `<p class="sum">${parts.join('<span class="dot">·</span>')}${leave}${clash}</p>${chase}${nudge}`;
}

// ---- 甘特图：按迭代分组，左边需求名固定，右边时间轴横向滚动 ----
const GT_W = 24; // 每天的宽度（px）
function ganttOf(groups: [string, Card[]][], laneOrder: Record<string, number>, plan?: SuggestPlan): string {
  const sug = new Map((plan?.items ?? []).map((x) => [x.id, x]));
  const today = todayYmd();
  type Bar = { c: Card; start: string; end: string; kind: "plan" | "later" | "done" | "my"; marks: { label: string; date: string }[]; s?: string };
  const bars = new Map<string, Bar>();
  for (const [, list] of groups)
    for (const c of list) {
      const sc = c.sched;
      const first = c.events.length ? ymdOf(c.events[c.events.length - 1].at) : today;
      const marks = sc ? keyMarks(sc) : [];
      const lastMark = marks.map((m) => m.date).sort().pop();
      let b: Bar;
      if (c.lane === "later" && c.postpone) b = { c, start: c.postpone.start, end: c.postpone.end, kind: "later", marks: [] };
      else if (sc?.my?.start && sc.my.end) b = { c, start: String(sc.my.start).slice(0, 10), end: String(sc.my.end).slice(0, 10), kind: "my", marks, s: sc.start };
      else if (c.lane === "done") b = { c, start: first, end: c.since ? ymdOf(c.since) : today, kind: "done", marks: [], s: sc?.start };
      else {
        // 设计期：从最早的截止节点（或进入设计那天）到最后一个截止节点
        const firstMark = marks.map((m) => m.date).sort()[0];
        const start = [first, ...(firstMark ? [shiftDay(firstMark, -3)] : [])].sort()[0];
        b = { c, start, end: lastMark ?? sc?.start ?? today, kind: "plan", marks, s: sc?.start };
      }
      if (b.end < b.start) b.end = b.start;
      bars.set(c.id, b);
    }
  const all = [...bars.values()];
  if (!all.length) return '<div class="gt-empty sv-empty">暂无需求</div>';
  const dates = [...all.flatMap((b) => [b.start, b.end, ...(b.s ? [b.s] : [])]), ...(plan?.items ?? []).map((x) => x.end)];
  const iterDates = groups.map(([k]) => k).filter((k) => k !== "9999");
  let from = [shiftDay(today, -7), ...dates].sort()[0];
  let to = [shiftDay(today, 14), ...dates, ...iterDates].sort().pop()!;
  if (from < shiftDay(today, -28)) from = shiftDay(today, -28);
  if (to > shiftDay(today, 120)) to = shiftDay(today, 120);
  from = shiftDay(from, -2);
  to = shiftDay(to, 3);
  const n = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  const x = (d: string) => Math.max(0, Math.min(n, (Date.parse(d) - Date.parse(from)) / 86_400_000)) * GT_W;
  const dayList = Array.from({ length: n }, (_, i) => shiftDay(from, i));
  // 背景：周末、今天、迭代发版
  const iters: string[] = [];
  for (let k = -6; k < 40; k++) { const d = iterAt(k); if (d >= from && d <= to) iters.push(d); }
  const overlay = [
    ...dayList.map((d, i) =>
      LEAVE.has(d) && !isWeekend(d)
        ? `<i class="gt-leave" style="left:${i * GT_W}px" data-tip="${esc(`${md(d)} 请假${LEAVE.get(d) ? `：${LEAVE.get(d)}` : ""}`)}"></i>`
        : isWeekend(d) ? `<i class="gt-wk" style="left:${i * GT_W}px"></i>` : "",
    ),
    ...iters.map((d) => `<i class="gt-iter" style="left:${x(d) + GT_W / 2}px" data-tip="${esc(`${md(d)} 迭代发版`)}"><b>${esc(md(d))}</b></i>`),
    today >= from && today <= to ? `<i class="gt-today" style="left:${x(today) + GT_W / 2}px"><b>今天</b></i>` : "",
  ].join("");
  const head = dayList
    .map((d, i) => {
      const dd = Number(d.slice(8, 10));
      const month = i === 0 || dd === 1 ? `<em>${Number(d.slice(5, 7))} 月</em>` : "";
      return `<span class="gt-day${isWeekend(d) ? " wk" : ""}${LEAVE.has(d) && !isWeekend(d) ? " lv" : ""}${d === today ? " now" : ""}">${month}${dd}</span>`;
    })
    .join("");
  const rel = (d: number) => (d < 0 ? `已过 ${-d} 天` : d === 0 ? "今天" : `剩 ${d} 天`);
  // 这一行排期里和别的排期重叠的日子：红色斜纹
  const clashMarks = (c: Card) =>
    (c.conflict?.overlaps ?? [])
      .flatMap((o) => o.days.map((d) => ({ d, name: o.name })))
      .filter((m, i, arr) => arr.findIndex((y) => y.d === m.d) === i)
      .map((m) => `<i class="gt-clash" style="left:${x(m.d)}px" data-tip="${esc(`${md(m.d)} 和「${m.name}」重叠`)}"></i>`)
      .join("");
  const ghost = (id: string) => {
    const g = sug.get(id);
    if (!g) return "";
    const gl = x(g.start);
    return `<span class="gt-ghost f-${g.fit}${g.manual ? " is-set" : ""}" style="left:${gl}px;width:${Math.max(GT_W, x(g.end) - gl + GT_W)}px" data-tip="${esc(g.manual ? `${g.plannedFrom === "meegle" ? "Meegle 已排的设计期" : "你定的设计排期"}：${md(g.start)} ～ ${md(g.end)} · ${g.advice}` : `建议设计期 第 ${g.order} 个：${md(g.start)} ～ ${md(g.end)}（约 ${g.days} 天）· ${g.advice}`)}"></span>`;
  };
  const rows = groups
    .map(([k, list]) => {
      const title = k === "9999" ? "未定迭代" : `${md(k)} 迭代`;
      const grp = `<div class="gt-grp"><div class="gt-lab"><b>${title}</b><span>${list.length} 条</span></div><div class="gt-track"></div></div>`;
      const items = [...list]
        .sort((a, b) => laneOrder[a.lane] - laneOrder[b.lane] || bars.get(a.id)!.end.localeCompare(bars.get(b.id)!.end))
        .map((c) => {
          const b = bars.get(c.id)!;
          const late = b.kind === "plan" && b.end < today;
          const left = x(b.start);
          const width = Math.max(GT_W * 0.6, x(b.end) - left + GT_W);
          const kindText = { plan: "设计期", later: "往后排后的预估设计期", done: "设计期（已过快审）", my: "我的排期（Meegle）" }[b.kind];
          const tip = `${kindText}：${md(b.start)} ～ ${md(b.end)}${late ? "，已过截止" : ""}`;
          // 过了截止还没做完：从截止日到今天画一段红色斜纹，看得出拖了多久
          const over = late ? `<span class="gt-over" style="left:${x(b.end) + GT_W}px;width:${Math.max(0, x(today) - x(b.end))}px" data-tip="${esc(`已过截止 ${-dayDiff(b.end)} 天`)}"></span>` : "";
          const marks = b.marks
            .map((m) => {
              const d = dayDiff(m.date);
              return `<i class="gt-mk ${markCls(d)}" style="left:${x(m.date) + GT_W / 2}px" data-tip="${esc(`${m.label} ${md(m.date)}（${rel(d)}）`)}"></i>`;
            })
            .join("");
          const sTick = b.s && b.s >= from && b.s <= to ? `<i class="gt-s" style="left:${x(b.s) + GT_W / 2}px" data-tip="${esc(`研发开工 ${md(b.s)}`)}"></i>` : "";
          const status = c.lane === "later" ? `<span class="gt-st">往后排</span>` : `<span class="gt-st t-${c.tone}">${esc(c.status)}</span>`;
          return `<div class="gt-row t-${late ? "danger" : c.tone}"${` data-detail="${esc(c.id)}" tabindex="0"`}>
  <div class="gt-lab">${laneIcon(c.lane === "later" ? "parked" : c.lane, "c-ico")}<span class="gt-name" data-tip="${esc(c.name)}">${esc(c.name)}</span>${status}</div>
  <div class="gt-track"><span class="gt-bar k-${b.kind}${late ? " late" : ""}" style="left:${left}px;width:${width}px" data-tip="${esc(tip)}"></span>${over}${ghost(c.id)}${clashMarks(c)}${sTick}${marks}</div>
</div>`;
        })
        .join("");
      return grp + items;
    })
    .join("");
  return `<div class="gt" data-today="${x(today)}"><div class="gt-scroll"><div class="gt-grid" style="--n:${n};--w:${GT_W}px">
  <div class="gt-headrow"><div class="gt-lab gt-corner">需求</div><div class="gt-track gt-days">${head}</div></div>
  <div class="gt-loadrow"><div class="gt-lab"><span>每日负载</span><em data-tip="每天排了几件事：只算你定下的排期（卡片上设的、填进 Meegle 的、往后排的预估）；2 件以上标红">?</em></div><div class="gt-track gt-load">${dayList
    .map((d) => {
      const l = isWeekend(d) ? [] : LOAD.get(d) ?? [];
      const cls = !l.length ? "" : l.length > 1 || LEAVE.has(d) ? " hot" : " one";
      return `<span class="ld${cls}"${l.length ? ` data-tip="${esc(`${md(d)}${LEAVE.has(d) ? "（请假）" : ""}：${l.map((w) => w.name).join("、")}`)}"` : ""}>${l.length || ""}</span>`;
    })
    .join("")}</div></div>
  <div class="gt-body"><div class="gt-overlay">${overlay}</div>${rows}</div>
</div></div></div>`;
}
const ymdOf = (d: Date) => new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10);

// ---- 一键脱敏：截图、演示用。服务器端把真实内容换成示例，页面和源码里都看不到真实信息 ----
let MASK = false;
const DEMO_NAMES = ["订单列表优化", "审批中心改版", "客户详情页新建", "报表导出升级", "消息通知设置", "首页数据看板", "权限管理调整", "规则配置中心", "流水查询页", "合同管理模块", "问卷发起流程", "工单处理台", "商品目录维护", "批量导入工具", "账号设置页", "异常处理流程"];
function maskCards(cards: Card[]) {
  const pms = [...new Set(cards.map((c) => c.pm).filter(Boolean) as string[])];
  const pmMap = new Map(pms.map((p, i) => [p, `产品 ${String.fromCharCode(65 + (i % 26))}`]));
  const scrub = (t: string) => {
    let x = t;
    for (const [p, m] of pmMap) x = x.split(p).join(m);
    return x.replace(/[\w.+-]+@[\w.-]+/g, "someone@example.com");
  };
  const projIds = [...new Set(cards.map((c) => c.project?.id).filter(Boolean) as string[])].sort();
  const projMap = new Map(projIds.map((p, i) => [p, `示例项目 ${String.fromCharCode(65 + (i % 26))}`]));
  [...cards].sort((a, b) => a.id.localeCompare(b.id)).forEach((c, k) => {
    const demoId = `demo-${k + 1}`;
    if (c.project) c.project = { id: c.project.id, name: projMap.get(c.project.id)! };
    const pm = c.pm ? pmMap.get(c.pm) : undefined;
    const open = c.p0.map((p, i) => ({ short: `待确认问题 ${i + 1}`, answer: p.answer ? "已答复（示例）" : undefined }));
    const pages = Number(c.desc?.match(/^出 (\d+) 页/)?.[1] ?? 0);
    const openShorts = open.filter((p) => !p.answer).map((p) => p.short).join("、");
    c.desc = c.desc?.startsWith("在等")
      ? `在等 ${pm ?? "产品"}：${openShorts || "答复"}`
      : pages
        ? `出 ${pages} 页：${Array.from({ length: Math.min(pages, 4) }, (_, i) => `页面 ${i + 1}`).join("、")}${pages > 4 ? "…" : ""}`
        : c.desc?.startsWith("要问产品")
          ? `要问产品：${openShorts}`
          : c.desc
            ? c.summary ? "示例：AI 已按预审出了稿，重点看深度介入页选哪个方向。" : "示例说明：这里本来是需求的一句话描述，脱敏后已隐藏。"
            : undefined;
    c.name = `示例需求 · ${DEMO_NAMES[k % DEMO_NAMES.length]}${k >= DEMO_NAMES.length ? ` ${Math.floor(k / DEMO_NAMES.length) + 1}` : ""}`;
    c.one = c.one ? "示例说明：这里本来是需求的一句话描述，脱敏后已隐藏。" : undefined;
    c.p0 = open;
    c.pm = pm;
    c.summary = c.summary ? "示例：AI 已按预审出了稿，重点看深度介入页选哪个方向。" : undefined;
    if (c.todo?.length) c.todo = c.todo.map(() => "示例：demo 没传上去，要重新导出");
    c.hint = c.hint ? "示例提示：这里是这张卡的补充说明。" : undefined;
    c.next = c.next ? "design-draft/demo" : undefined;
    c.extra = c.extra.map((x) => (x.includes("：") && !x.startsWith("已催") ? `${x.split("：")[0]}：（已隐藏）` : scrub(x)));
    c.events = c.events.map((e) => ({ at: e.at, text: scrub(e.text) }));
    c.links = [];
    if (c.cells) c.cells = { ...c.cells, pages: c.cells.pages.map((p, i) => ({ name: `页面 ${i + 1}`, key: p.key })) };
    if (c.postpone) c.postpone = { ...c.postpone, comment: undefined, meegle_error: undefined };
    for (const b of [...c.acts, ...c.menu]) {
      if (b.arg) b.arg = demoId;
      if (b.href) b.href = "#";
    }
    if (c.shots) c.shots = { job: demoId, n: c.shots.n };
    if (c.attach) c.attach = { ...c.attach, url: undefined, job: demoId };
    if (c.lane === "handed") { c.status = "已转给其他设计师"; c.hint = "已转给其他设计师（脱敏）"; }
    c.id = demoId;
  });
}

const ST_LABEL: Record<Status, string> = { good: "健康", watch: "需要关注", bad: "危险", none: "样本少" };
const ST_ICON: Record<Status, string> = {
  good: '<path d="M5 12.5l4.2 4.2L19 7"/>',
  watch: '<path d="M12 7v6"/><path d="M12 17h.01"/>',
  bad: '<path d="M7 7l10 10M17 7L7 17"/>',
  none: '<path d="M6 12h12"/>',
};
/** 指标卡：颜色 + 图标 + 文字三样一起表示健康程度（不只靠颜色）；门槛写在悬停说明里 */
const tileHtml = (t: Tile) => {
  const st: Status = t.status ?? (t.warn ? "watch" : "none");
  const tip = [t.tip, t.rule ? `判定：${t.rule}` : "", st === "none" && t.rule ? "样本还少（不到 3 个），先不判" : ""].filter(Boolean).join("。");
  return `<div class="st-tile st-${st}" data-tip="${esc(tip)}"><span class="st-top"><span class="st-label">${esc(t.label)}</span><span class="st-pill"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ST_ICON[st]}</svg>${ST_LABEL[st]}</span></span><b class="st-value">${esc(t.value)}</b><span class="st-sub">${esc(t.sub)}</span></div>`;
};

/** 指标页：交权进度。每类要你拍板的决定，agent 的建议和你的选择一致了多少次 */
function delegationHtml(showTest: boolean, mask: boolean): string {
  const s = loadState();
  const rows = computeDelegation(showTest, s);
  const stTxt = { ready: "可以交给 agent", watch: "继续观察", far: "差得远" };
  const list = rows
    .map((r) => {
      const rate = r.n ? Math.round((r.agree / r.n) * 100) : 0;
      const fill = Math.min(100, Math.round((r.n / READY_N) * 100));
      return `<li class="dg-row dg-${r.status}" data-tip="${esc(r.tip)}"><div class="dg-main"><span class="dg-label">${esc(r.label)}</span><span class="dg-hint">${esc(r.hint)}</span></div>
<div class="dg-bar" aria-hidden="true"><i style="width:${fill}%"></i></div>
<span class="dg-num">${r.n ? `${rate}%` : "—"}<small>${r.agree}/${r.n} 次一致</small></span><span class="dg-st">${r.status === "ready" && r.kind === "send_pm" ? "P0 写得够好" : stTxt[r.status]}</span></li>`;
    })
    .join("");
  const off = (s.decisions ?? []).filter((d) => !d.agree && (showTest || !isTest(d.work_item_id))).slice(-6).reverse();
  const offHtml = mask
    ? ""
    : off.length
      ? `<h3 class="st-h">最近不一致的</h3><ul class="cr-list">${off
          .map(
            (d) =>
              `<li><div class="cr-main"><span class="cr-kind">${esc(DECISION_LABEL[d.kind])}</span><span class="cr-name">${esc(d.req_name)}</span><span class="cr-when">${esc(d.at.slice(5, 10))}</span><p class="cr-detail">agent：${esc(d.agent)} → 你：${esc(d.human)}${d.reason ? ` · agent 的理由：${esc(d.reason.slice(0, 200))}` : ""}</p></div></li>`,
          )
          .join("")}</ul>`
      : "";
  return `<h3 class="st-h st-h-big" data-tip="${esc(`要你拍板的地方，agent 先给一个建议，你照常决定。某类决定满 ${READY_N} 次、一致率到 ${Math.round(READY_RATE * 100)}%，可以考虑交给 agent 自己定、事后汇报`)}">交权进度</h3>
<ul class="dg-list">${list}</ul>
${offHtml}`;
}

/** 指标页：注意力。流水线越快，发给人的消息越多；看你和每位产品被打扰了多少、积压了多少 */
function attentionHtml(showTest: boolean, mask: boolean): string {
  const a = computeAttention(showTest);
  const tiles = a.tiles
    .map(tileHtml)
    .join("");
  const rows = a.pms
    .map((p, i) => `<tr><td>${mask ? `产品 ${i + 1}` : esc(p.name)}</td><td class="r-num">${p.msgs}</td><td class="r-num">${p.interrupts}</td><td class="r-num">${p.open || "—"}</td><td class="r-num">${p.oldest ?? "—"}</td><td class="r-num">${p.median ?? "—"}</td><td class="r-num">${p.defaulted || "—"}</td></tr>`)
    .join("");
  return `<h3 class="st-h st-h-big" data-tip="不急的事合进汇总：给你的 10:00 / 16:00，给产品的 10:30 / 16:30；急的需求才马上私信">注意力<span class="st-range">近 7 天</span></h3>
<div class="st-grid">${tiles}</div>
${rows ? `<div class="tbl-wrap cr-weeks"><table class="tbl"><thead><tr><th>产品</th><th class="r-num" data-tip="近 7 天机器人私信他的条数，汇总算一条">收到</th><th class="r-num" data-tip="不等汇总、马上发的">打断</th><th class="r-num" data-tip="发出去还没答的问题数">待答</th><th class="r-num">最久等了</th><th class="r-num" data-tip="近 30 天从发出到答复的中位数">答复用时</th><th class="r-num" data-tip="近 30 天到期没回、按建议答案处理的次数">按默认</th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}`;
}

/** 指标页下半部分：预审准确度 + 每周复盘清单（每条纠正可以选进考题或忽略） */
function accuracyHtml(showTest: boolean, mask: boolean): string {
  const a = computeAccuracy(showTest);
  const tiles = a.tiles
    .map(tileHtml)
    .join("");
  const weekRows = a.weeks
    .map((w) => `<tr><td>${esc(w.week)} 那周</td><td class="r-num">${w.reviews}</td><td class="r-num">${w.proposed}</td><td class="r-num">${w.fp}</td><td class="r-num">${w.rewritten}</td><td class="r-num">${w.pages}</td><td class="r-num">${w.missed}</td></tr>`)
    .join("");
  const stTxt: Record<string, string> = { new: "待复盘", exam: "已选进考题", dismissed: "不算错" };
  const list = mask
    ? `<p class="sv-empty">脱敏中，不显示纠正明细。</p>`
    : a.items.length
      ? `<ul class="cr-list">${a.items
          .map((c) => {
            const acts =
              c.status === "new"
                ? btnHtml({ label: "选进考题", act: "correction_exam", arg: c.id, tip: "这道 PRD 会做成固定考题，标准答案按你纠正后的结论；复盘时在 Claude 里说「把选中的错题做成考题」" }) +
                  btnHtml({ label: "不算错", act: "correction_dismiss", arg: c.id, tip: "看过了，这次不算预审判错（例如只是你这次先不出这页），不计入准确度" })
                : btnHtml({ label: "撤回", act: "correction_reopen", arg: c.id, tip: "放回待复盘" });
            const detail = [c.short ? `「${c.short}」` : "", c.before ? `预审：${c.before}` : "", c.after ? `→ ${c.after}` : ""].filter(Boolean).join(" ");
            return `<li class="cr-${c.status}"><div class="cr-main"><span class="cr-kind">${esc(KIND_LABEL[c.kind])}</span><span class="cr-name">${esc(c.req_name)}</span><span class="cr-when">${esc(c.at.slice(5, 10))}</span>${detail ? `<p class="cr-detail">${esc(detail.slice(0, 300))}</p>` : ""}</div><span class="cr-st">${stTxt[c.status]}</span><span class="cr-acts">${acts}</span></li>`;
          })
          .join("")}</ul>`
      : `<p class="sv-empty">近 30 天没有纠正</p>`;
  return `<h3 class="st-h st-h-big" data-tip="从你和产品对预审的纠正里算；点「不算错」的不计入">预审准确度<span class="st-range">近 30 天</span></h3>
<div class="st-grid">${tiles}</div>
<div class="tbl-wrap cr-weeks"><table class="tbl"><thead><tr><th>周</th><th class="r-num">预审</th><th class="r-num">提的 P0</th><th class="r-num">误报</th><th class="r-num">改写</th><th class="r-num">分流判错</th><th class="r-num">漏判</th></tr></thead><tbody>${weekRows}</tbody></table></div>
<h3 class="st-h" data-tip="真是预审判错的「选进考题」，复盘时在 Claude 里做成考题、改规则、跑考题验证；不是预审的问题点「不算错」">复盘清单</h3>
${list}`;
}

// ---- 项目：按 Meegle「关联项目」把需求归到项目下 ----
type PjLevel = "good" | "watch" | "bad";
const PJ_RANK: Record<PjLevel, number> = { bad: 0, watch: 1, good: 2 };
const PJ_LABEL: Record<PjLevel, string> = { good: "正常", watch: "关注", bad: "危险" };
/** Meegle 风险：High → 危险，Medium → 关注；项目状态写了延期、风险也算 */
function pjMeegleLevel(p?: ProjectInfo): PjLevel {
  const risk = p?.risk ?? "";
  const health = p?.health ?? "";
  if (/high|高风险/i.test(risk) || /延期|严重|delay/i.test(health)) return "bad";
  if (/medium|中风险/i.test(risk) || /风险|关注|risk/i.test(health)) return "watch";
  return "good";
}
const designEnd = (c: Card) => c.mySched?.end ?? c.sched?.my?.end;
/** 设计排期结束日 vs 项目上线日：晚于上线 → 危险；上线前 5 天内 → 关注 */
function pjDesignLevel(c: Card, goLive?: string): PjLevel {
  const end = designEnd(c);
  if (!goLive || !end || !["me", "pm", "ai"].includes(c.lane) || dayDiff(goLive) < 0) return "good";
  const gap = Math.round((Date.parse(goLive) - Date.parse(end)) / 86_400_000);
  return gap < 0 ? "bad" : gap <= 5 ? "watch" : "good";
}
const worst = (xs: PjLevel[]): PjLevel => xs.reduce<PjLevel>((a, b) => (PJ_RANK[b] < PJ_RANK[a] ? b : a), "good");
const PJ_LANE: Partial<Record<Lane, string>> = { me: "轮到你", pm: "等产品", ai: "AI 出稿中", later: "往后排" };

function projectsView(cards: Card[]): { html: string; count: number; hot: boolean } {
  const st = loadState().projects;
  const info = st?.items ?? {};
  // 你担任角色的项目：同步时查到的名单，加上概况里写了你角色的
  const ids = new Set([...(st?.mine ?? []), ...Object.entries(info).filter(([, p]) => p.my_roles?.length).map(([id]) => id)]);
  const reqsOf = new Map<string, Card[]>();
  for (const c of cards) if (c.project && ["me", "pm", "ai", "done", "later"].includes(c.lane)) (reqsOf.get(c.project.id) ?? reqsOf.set(c.project.id, []).get(c.project.id)!).push(c);
  const rows = [...ids].map((id) => {
    const p = info[id];
    const list = reqsOf.get(id) ?? [];
    // 过了计划上线日还没上线（全量上线、复盘中的不算）
    const overdue = !p?.ended && p?.go_live && dayDiff(p.go_live) < 0 && !/rolled out|retrospective/i.test(`${p.status} ${p.nodes?.map((n) => n.name).join(" ")}`) ? "watch" : "good";
    const lv = p?.ended ? "good" : worst([pjMeegleLevel(p), overdue as PjLevel, ...list.map((c) => pjDesignLevel(c, p?.go_live))]);
    return { id, list, p, lv, name: list[0]?.project?.name || p?.name || id };
  });
  if (MASK) {
    const names = new Map([...cards].filter((c) => c.project).map((c) => [c.project!.id, c.project!.name]));
    rows.sort((a, b) => a.id.localeCompare(b.id)).forEach((r, i) => (r.name = names.get(r.id) ?? `示例项目 ${i + 1}`));
  }
  const live = rows.filter((r) => !r.p?.ended);
  const ended = rows.filter((r) => r.p?.ended);
  const turn = (r: (typeof rows)[number]) => (r.p?.my_turn?.length ? 0 : 1);
  live.sort((a, b) => turn(a) - turn(b) || PJ_RANK[a.lv] - PJ_RANK[b.lv] || (a.p?.go_live ?? "9999").localeCompare(b.p?.go_live ?? "9999"));
  const reqRow = (c: Card, goLive?: string) => {
    const end = designEnd(c);
    const lv = pjDesignLevel(c, goLive);
    const endTip = goLive && end ? `设计排期到 ${end}，项目 ${goLive} 上线` : "";
    return `<li data-detail="${esc(c.id)}"><span class="lt-name">${esc(c.name)}</span><span class="lt-m${c.lane === "done" ? " lt-done" : ""}">${esc(PJ_LANE[c.lane] ?? c.status)}</span>${end && c.lane !== "done" ? `<span class="lt-info pj-end pj-${lv}"${endTip ? ` data-tip="${esc(endTip)}"` : ""}>设计到 ${esc(md(end))}${lv === "bad" ? " · 晚于上线" : ""}</span>` : ""}</li>`;
  };
  const order = (c: Card) => ({ me: 0, pm: 1, ai: 2, later: 3, done: 4 })[c.lane as string] ?? 5;
  const link = (id: string) => (!MASK && /^\d+$/.test(id) && meegleProjectUrl(id) ? `<a class="pj-link" href="${esc(meegleProjectUrl(id)!)}" target="_blank" rel="noreferrer">Meegle<span class="ext">↗</span></a>` : "");
  const roles = (p?: ProjectInfo) => (p?.my_roles?.length ? `<span class="pj-role" data-tip="你在这个项目上的角色">${esc(p.my_roles.join("、"))}</span>` : "");
  const block = (r: (typeof rows)[number]) => {
    const p = r.p;
    const d = p?.go_live ? dayDiff(p.go_live) : undefined;
    const node = p?.nodes?.length ? p.nodes.map((n) => nodeCn(n.name)).join("、") : p?.status;
    const tip = [p?.status ? `Meegle 状态：${p.status}` : "", p?.risk ? `风险：${p.risk}` : "", p?.health ? `项目状态：${p.health}` : "", p?.start ? `开始：${p.start}` : "", p?.priority ? `优先级：${p.priority}` : "", !MASK && p?.ux?.length ? `项目 UI&UX：${p.ux.join("、")}` : ""].filter(Boolean).join("\n");
    const pill = !p ? '<span class="pj-st pj-none" data-tip="还没从 Meegle 读到这个项目的概况，点顶栏「刷新」">未同步</span>' : `<span class="pj-st pj-${r.lv}">${PJ_LABEL[r.lv]}</span>`;
    const facts = [
      roles(p),
      p?.my_turn?.length ? `<span class="pj-turn" data-tip="这些进行中的节点负责人有你">轮到你 · ${esc(p.my_turn.map(nodeCn).join("、"))}</span>` : node ? `<span class="lt-info">${esc(node)}</span>` : "",
      p?.go_live ? `<span class="lt-info pj-live ${markCls(d!)}" data-tip="计划上线 ${esc(p.go_live)}">上线 ${esc(md(p.go_live))} · ${esc(relDay(d!))}</span>` : "",
      !MASK && p?.pm?.length ? `<span class="lt-info">PM ${esc(p.pm.join("、"))}</span>` : "",
      p?.req_total ? `<span class="lt-info" data-tip="项目下关联的需求">${p.req_total} 条需求</span>` : "",
    ].join("");
    const reqs = r.list.length ? `<ul class="sv-list">${[...r.list].sort((a, b) => order(a) - order(b)).map((c) => reqRow(c, p?.go_live)).join("")}</ul>` : "";
    return `<div class="pj"><div class="pj-head"${tip ? ` data-tip="${esc(tip)}"` : ""}>${pill}<b class="pj-name">${esc(r.name)}</b>${facts}<span class="c-sp"></span>${link(r.id)}</div>${reqs}</div>`;
  };
  const synced = st?.at ? `<span class="st-range" data-tip="顶栏「刷新」时从 Meegle 同步">${esc(hm(new Date(st.at)))} 同步</span>` : "";
  const endedHtml = ended.length
    ? `<details class="pj-ended"><summary class="st-h">已结束<span class="st-range">${ended.length}</span></summary><ul class="sv-list">${ended
        .map((r) => `<li><span class="lt-name">${esc(r.name)}</span>${roles(r.p)}<span class="lt-m">${esc(/terminat/i.test(r.p?.status ?? "") ? "已终止" : "已关闭")}</span><span class="c-sp"></span>${link(r.id)}</li>`)
        .join("")}</ul></details>`
    : "";
  const html = `<section class="side-view projects-view"><h2 class="sv-h">项目<span>${live.length}</span></h2>
${rows.length ? `<div class="pj-top">${synced}</div>${live.map(block).join("")}${endedHtml}` : `<p class="sv-empty">还没有项目数据，点顶栏「刷新」从 Meegle 拉你担任角色的项目。</p>`}
</section>`;
  return { html, count: live.length, hot: live.some((r) => r.lv === "bad" || !!r.p?.my_turn?.length) };
}

/** 页面文案里写的是「Slack」，按实际用的聊天平台换掉 */
export function boardHtml(showTest: boolean, mask = false): string {
  return renderBoard(showTest, mask).replaceAll("Slack", CHAT_NAME);
}
function renderBoard(showTest: boolean, mask = false): string {
  MASK = mask;
  const { cards: all, weekly: weekly0, ledger: ledger0 } = buildCards();
  if (mask) maskCards(all);
  const weekly = mask ? undefined : weekly0;
  const ledger = mask ? undefined : ledger0;
  const cards = all.filter((c) => showTest || !c.test);
  computeConflicts(cards);
  const testCount = all.filter((c) => c.test).length;
  const widths: string[] = [];
  const lanesHtml = LANES.map((l) => {
    const list = cards.filter((c) => c.lane === l.key).sort((a, b) => days(b.since) - days(a.since));
    // 有卡片的列一样宽，空列收窄
    const w = list.length ? 1 : 0.6;
    widths.push(`minmax(${list.length ? 280 : 168}px, ${w.toFixed(2)}fr)`);
    return `<section class="lane lane-${l.key}${list.length ? "" : " is-empty"}">
  <h2 data-tip="${esc(l.hint)}">${laneIcon(l.key, "l-ico")}${l.title}<span class="count">${list.length}</span></h2>
  ${list.length ? `<div class="cards">${list.map(cardHtml).join("")}</div>` : `<p class="l-empty">${l.key === "me" ? "没有要你处理的" : "暂无"}</p>`}
</section>`;
  }).join("");
  const total = cards.filter((c) => c.lane !== "parked").length;
  const live = cards.filter((c) => ["me", "pm", "ai", "done"].includes(c.lane));
  const iterCount = new Map<string, number>();
  for (const c of live) { const k = c.sched?.iteration ?? "none"; iterCount.set(k, (iterCount.get(k) ?? 0) + 1); }
  const iterTabs = [...iterCount.entries()]
    .sort(([a], [b]) => (a === "none" ? "9999" : a).localeCompare(b === "none" ? "9999" : b))
    .map(([k, v]) => `<button type="button" role="tab" data-iter-f="${k}"><span>${k === "none" ? "未定迭代" : `${md(k)} 迭代`}</span><b>${v}</b></button>`)
    .join("");
  const extraTpl = cards
    .filter((c) => c.lane === "later" || c.lane === "parked" || c.lane === "handed")
    .map((c) => `<div class="tpl-holder" data-id="${esc(c.id)}" hidden><template class="detail">${detailHtml(c)}</template></div>`)
    .join("");
  const lanes = `${extraTpl}<div class="shell">
  <div class="shell-head">
    <div class="flt" role="tablist" aria-label="按迭代筛选">
      <button type="button" role="tab" data-iter-f=""><span>全部</span><b>${live.length}</b></button>${iterTabs}
    </div>
    <div class="flt-r">
      <div class="seg" role="group" aria-label="视图"><button type="button" data-view="board" data-tip="按状态分列">看板</button><button type="button" data-view="list" data-tip="一列往下排，适合窄屏">列表</button></div>
    </div>
  </div>
  <div class="lanes" style="--cols:${widths.join(" ")}">${lanesHtml}</div>
</div>`;
  const later = cards.filter((c) => c.lane === "later");
  const meegleState: Record<string, string> = { queued: "Meegle 写入中…", done: "已写进 Meegle", failed: "Meegle 没写上", skip: "没写 Meegle" };
  const laterHtml = `<section class="side-view later-view"><h2 class="sv-h">已往后排<span>${later.length}</span></h2>${later.length
    ? `<ul class="sv-list">${later
        .map((c) => {
          const p = c.postpone!;
          const st = `<span class="lt-m lt-${p.meegle}"${p.meegle_error ? ` data-tip="${esc(p.meegle_error)}"` : ""}>${p.meegle === "queued" ? '<i class="spin" aria-hidden="true"></i>' : ""}${meegleState[p.meegle]}</span>`;
          return `<li data-detail="${esc(c.id)}"><span class="lt-name">${esc(c.name)}</span><span class="lt-info">排到 ${esc(p.to_iteration ? md(p.to_iteration) : "下个")} 迭代 · 设计 ${esc(md(p.start))}～${esc(md(p.end))}</span>${farTag(c)}${st}<span class="c-sp"></span>${c.acts.map((b) => btnHtml(b)).join("")}</li>`;
        })
        .join("")}</ul>`
    : `<p class="sv-empty">没有往后排的需求。这个迭代排不下时，在卡片「⋯」里点「往后排」。</p>`}</section>`;
  const handed = cards.filter((c) => c.lane === "handed");
  const handedHtml = `<section class="side-view handed-view"><h2 class="sv-h">已转出<span>${handed.length}</span></h2>${handed.length
    ? `<ul class="sv-list">${handed.map((c) => `<li data-detail="${esc(c.id)}"><span class="lt-name">${esc(c.name)}</span><span class="lt-info">${esc(c.status)}</span><span class="lt-m">${esc((c.hint ?? "").split(" · ").slice(1).join(" · "))}</span><span class="c-sp"></span>${c.acts.map((b) => btnHtml(b)).join("")}</li>`).join("")}</ul>`
    : `<p class="sv-empty">没有转出去的需求。需要别人接手时，在卡片「⋯」里点「转给其他设计师」。</p>`}</section>`;
  const projectsHtml0 = projectsView(cards);
  const parked = cards.filter((c) => c.lane === "parked");
  const parkedHtml = `<section class="side-view parked-view"><h2 class="sv-h">不需要设计<span>${parked.length}</span></h2>${parked.length
    ? `<ul class="sv-list">${parked.map((c) => `<li data-detail="${esc(c.id)}"><span class="lt-name">${esc(c.name)}</span><span class="c-sp"></span>${c.acts.map((b) => btnHtml(b)).join("")}</li>`).join("")}</ul>`
    : `<p class="sv-empty">没有标记为不需要设计的需求。</p>`}</section>`;

  // 设计系统待优化：待办池 → 排进迭代（这时才建 Meegle 单）→ 开工 → 发布生效 → 回流 → 验证生效
  const ds = loadState().ds_backlog;
  const dsAll = Object.values(ds?.items ?? {});
  const dsPending = Object.values(ds?.batches ?? {}).filter((b) => b.status === "pending" && b.items.length).sort((a, b) => b.at.localeCompare(a.at))[0];
  const dsWeeks = (iso: string) => Math.floor((Date.now() - Date.parse(iso)) / (7 * 86400_000));
  const dsPool = dsAll.filter((x) => x.status === "backlog").sort((a, b) => b.hits - a.hits || a.at.localeCompare(b.at));
  const dsBf = (x: (typeof dsAll)[number]) => Object.entries(x.backflow ?? {}).filter(([, v]) => v.state === "pending");
  const dsWork = dsAll
    .filter((x) => ["queued", "failed", "filed"].includes(x.status) && !(x.live_at && !dsBf(x).length && x.effect !== "regressed"))
    .sort((a, b) => (b.filed_at ?? b.at).localeCompare(a.filed_at ?? a.at));
  const dsLive = dsAll.filter((x) => x.live_at && !dsBf(x).length && x.effect !== "regressed");
  const dsOpen = dsWork.length;
  const dsMeta = (x: (typeof dsAll)[number]) =>
    `<span class="lt-info" data-tip="${esc([x.detail, x.impact ? `影响：${x.impact.layer} · ${x.impact.where}${x.impact.usages ? ` · 现有 ${x.impact.usages} 处` : ""}${x.impact.breaking ? " · 会改变现有页面" : ""}\n建议：${x.impact.approach}` : ""].filter(Boolean).join("\n"))}">${esc(x.kind)} · ${esc(x.priority)} · ${x.hits} 个需求${x.impact?.breaking ? " · ⚠️ 改现有页面" : ""}</span>`;
  const claudeBtn = (x: (typeof dsAll)[number], what: "design" | "code") =>
    btnHtml({ label: what === "design" ? "出组件方案" : "改代码", href: `claude://code/new?folder=${encodeURIComponent(CONSOLE_DS)}&q=${encodeURIComponent(startPrompt(x, what))}`, tip: what === "design" ? "在 设计系统仓库 开一个 Claude 对话，先用 Claude Design 出组件方案，不改代码" : "在 设计系统仓库 开一个 Claude 对话改代码，带好影响评估和要改的地方" });
  const dsStep = (x: (typeof dsAll)[number]) => {
    if (x.status === "queued") return `<span class="lt-m lt-queued"><i class="spin" aria-hidden="true"></i>建单中</span>`;
    if (x.status === "failed") return `<span class="lt-m lt-failed" data-tip="${esc(x.meegle_error ?? "")}">没建上</span>${btnHtml({ label: "重试", act: "ds_plan", arg: x.id, tip: "按上次选的迭代重新建单" })}`;
    if (x.effect === "regressed") return `<span class="lt-m lt-failed" data-tip="${esc(x.effect_note ?? "")}">修了没生效</span>${claudeBtn(x, "code")}`;
    if (x.live_at) return `<span class="lt-m lt-done">已生效</span>`;
    if (needsPublish(x)) return `<span class="lt-m lt-failed" data-tip="Meegle 已完成，但出稿用的设计系统还没发新版；同步 Claude Design 里的设计系统、重新部署机器人后才生效">待发布设计系统</span>`;
    const it = x.iteration ? `${md(x.iteration)} 迭代` : x.plan === "current" ? "本迭代" : "下个迭代";
    return `<span class="lt-m">${esc(it)} · 进行中</span>${x.kind === "缺组件" || x.kind === "不合理" ? claudeBtn(x, "design") : ""}${claudeBtn(x, "code")}`;
  };
  const meegleBtn = (x: (typeof dsAll)[number]) => (x.meegle_id ? btnHtml({ label: "Meegle", href: `https://project.feishu.cn/<your-space>/story/detail/${encodeURIComponent(x.meegle_id)}` }) : "");
  const workHtml = dsWork
    .map((x) => {
      const bf = dsBf(x)
        .map(([wid, v]) => `<li class="ds-bf"><span class="lt-info">↳ ${esc(v.name)}</span><span class="c-sp"></span>${btnHtml({ label: "换新组件重出", act: "ds_backflow", arg: `${x.id}|${wid}`, primary: true, confirm: `「${v.name}」按新组件重出？只换掉之前手拼的那部分，其他设计不动。`, tip: "这个需求的稿子之前手拼过它，换成设计系统里的" })}${btnHtml({ label: "不换", act: "ds_backflow_skip", arg: `${x.id}|${wid}` })}</li>`)
        .join("");
      return `<li><span class="lt-name">${esc(x.title)}</span>${dsMeta(x)}${dsStep(x)}<span class="c-sp"></span>${meegleBtn(x)}</li>${bf}`;
    })
    .join("");
  const poolHtml = dsPool
    .map(
      (x) =>
        `<li><span class="lt-name">${esc(x.title)}</span>${dsMeta(x)}<span class="lt-m"${dsWeeks(x.at) >= 4 ? ' data-tip="8 周没再出现会自动归档"' : ""}>等了 ${dsWeeks(x.at)} 周</span><span class="c-sp"></span>${btnHtml({ label: "排进下个迭代", act: "ds_plan", arg: `${x.id}|next`, primary: true, confirm: `「${x.title}」排进下个迭代？会在 Meegle 建你名下的个人需求。` })}${btnHtml({ label: "本迭代", act: "ds_plan", arg: `${x.id}|current`, confirm: `「${x.title}」排进本迭代？会在 Meegle 建你名下的个人需求。` })}${btnHtml({ label: "移出", act: "ds_drop", arg: x.id, confirm: `「${x.title}」移出待办池？以后不再提。` })}</li>`,
    )
    .join("");
  const dsHtml = `<section class="side-view ds-view"><h2 class="sv-h">设计系统待优化<span>${dsOpen}</span></h2>
${dsPending ? `<div class="rv-nudge"><span class="rv-t">${esc(dsPending.id)} · ${dsPending.items.length} 条待过目</span><span class="c-sp"></span>${dsPending.msg ? btnHtml({ label: "去 Slack 过目", href: `/go?c=${encodeURIComponent(dsPending.msg.channel)}&t=${encodeURIComponent(dsPending.msg.ts)}`, primary: true, tip: "改标题、说明，去掉的以后不再提；确认后进待办池" }) : ""}</div>` : ""}
<h3 class="st-h">进行中<span class="st-range">${dsWork.length}</span></h3>
${dsWork.length ? `<ul class="sv-list">${workHtml}</ul>` : `<p class="sv-empty">没有排进迭代的。</p>`}
<h3 class="st-h">待办池<span class="st-range">${dsPool.length}${dsPool.length ? ` · 最久 ${Math.max(...dsPool.map((x) => dsWeeks(x.at)))} 周` : ""}</span></h3>
${dsPool.length ? `<ul class="sv-list">${poolHtml}</ul>` : `<p class="sv-empty">池子是空的。每周一整理，Slack 里过目后进这里。</p>`}
${dsLive.length ? `<h3 class="st-h">已生效<span class="st-range">${dsLive.length}</span></h3><ul class="sv-list">${dsLive.map((x) => `<li><span class="lt-name">${esc(x.title)}</span>${dsMeta(x)}<span class="lt-m lt-done"${x.effect_note ? ` data-tip="${esc(x.effect_note)}"` : ""}>${x.effect === "verified" ? "确认生效" : "已发布"}</span><span class="c-sp"></span>${meegleBtn(x)}</li>`).join("")}</ul>` : ""}
</section>`;

  // 流水线指标：都是汇总数字，不带需求名，脱敏时照常显示
  const mt = computeMetrics(showTest);
  const goals = computeTargets(showTest);
  const statsHtml = `<section class="side-view stats-view"><h2 class="sv-h">流水线指标</h2>
<h3 class="st-h st-h-top" data-tip="设计介入得够不够早、问题有没有赶在研发开工前定下、多久能过稿。开工日期取 Meegle 排期">设计目标</h3>
<div class="st-grid">${goals.map(tileHtml).join("")}</div>
<h3 class="st-h st-h-big">流水线指标<span class="st-range">近 30 天</span></h3>
<div class="st-grid">${mt.tiles
    .map(tileHtml)
    .join("")}</div>
<h3 class="st-h">本周</h3>
<ul class="st-week">${mt.week.map((w) => `<li><b>${w.n}</b><span>${esc(w.label)}</span></li>`).join("")}</ul>
${delegationHtml(showTest, mask)}
${attentionHtml(showTest, mask)}
${accuracyHtml(showTest, mask)}</section>`;

  // 2) 迭代排期：按迭代分组的表格
  const rows = cards.filter((c) => c.lane !== "parked");
  const groups = new Map<string, Card[]>();
  for (const c of rows) {
    const k = c.sched?.iteration ?? "9999";
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(c);
  }
  const laneOrder: Record<string, number> = { me: 0, pm: 1, ai: 2, done: 3, later: 4 };
  const tbody = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, list]) => {
      const it = list[0].sched;
      const head = k === "9999" ? "未定迭代" : `${md(k)} 迭代`;
      const sub = [`${list.length} 条`, it?.start && k !== "9999" ? `研发开工 ${md(it.start)}` : ""].filter(Boolean).join(" · ");
      const trs = list
        .sort((a, b) => laneOrder[a.lane] - laneOrder[b.lane] || days(b.since) - days(a.since))
        .map((c) => {
          const status = c.lane === "later" && c.postpone ? `<span class="pill t-mute"><span>已往后排 → ${esc(c.postpone.to_iteration ? md(c.postpone.to_iteration) : "下个")}</span></span>` : pillHtml(c);
          return `<tr class="row t-${c.tone}"${` data-detail="${esc(c.id)}" tabindex="0"`}>
  <td class="r-name"><div>${laneIcon(c.lane === "later" ? "parked" : c.lane, "c-ico")}<span>${esc(c.name)}</span></div></td>
  <td>${status}</td><td>${triageTag(c, "c-tri") || '<span class="r-dim">—</span>'}</td><td class="r-dim">${esc(c.pm ?? "—")}</td><td class="r-mk">${keyChip(c) || '<span class="r-dim">—</span>'}</td>
  <td class="r-num">${c.remaining ? `${c.remaining} 天` : "—"}</td></tr>`;
        })
        .join("");
      return `<tr class="grp"><td colspan="6"><b>${head}</b><span>${sub}</span></td></tr>${trs}`;
    })
    .join("");
  const plan = suggestPlan(cards.filter((c) => showTest || !c.test), MASK ? {} : loadState().sched_writes);
  const ganttHtml = ganttOf([...groups.entries()].sort(([a], [b]) => a.localeCompare(b)), laneOrder, plan);
  const fitText: Record<SuggestItem["fit"], string> = { ok: "按时", tight: "偏紧", late: "赶不上", overdue: "已过截止", free: "无截止" };
  const meegleTxt: Record<string, string> = { queued: "Meegle 写入中…", done: "已填进 Meegle", failed: "Meegle 没写上", local: "只记在看板上" };
  const fillable = plan.items.filter((x) => x.action === "meegle" && !(x.meegle && x.meegle.status !== "failed" && x.meegle.start === x.start && x.meegle.end === x.end));
  const sugRows = plan.items
    .map((x) => {
      const act =
        x.action === "postpone"
          ? btnHtml({ label: "往后排", dialog: "postpone", arg: x.id, tip: `打开往后排弹框，日期按建议填好：${md(x.start)} ～ ${md(x.end)}` }).replace("data-dialog", `data-start="${x.start}" data-end="${x.end}" data-dialog`)
          : x.action === "meegle"
            ? x.meegle && x.meegle.start === x.start && x.meegle.end === x.end && x.meegle.status !== "failed"
              ? `<span class="lt-m lt-${x.meegle.status}">${x.meegle.status === "queued" ? '<i class="spin" aria-hidden="true"></i>' : ""}${meegleTxt[x.meegle.status]}</span>`
              : btnHtml({ label: "填进 Meegle", act: "meegle_schedule", arg: x.id, confirm: `把「${x.name}」的设计期 ${md(x.start)} ～ ${md(x.end)}（约 ${x.days} 天）填进 Meegle「UI/UX 设计」排期？`, tip: "只填 Meegle「UI/UX 设计」节点的计划排期，不发评论" })
            : "";
      return `<li class="sg f-${x.fit}" data-detail="${esc(x.id)}">
  <span class="sg-n">${x.order}</span>
  <span class="sg-name">${laneIcon(x.lane, "c-ico")}<span>${esc(x.name)}</span></span>
  <span class="sg-when">${esc(md(x.start))}～${esc(md(x.end))}<em>${x.days} 天</em></span>
  <span class="sg-dl">${x.deadline ? `${esc(x.deadlineLabel ?? "截止")} ${esc(md(x.deadline))}` : "—"}</span>
  <span class="sg-fit">${fitText[x.fit]}${x.lateDays > 0 && (x.fit === "late" || x.fit === "overdue") ? ` ${x.lateDays} 天` : ""}</span>
  <span class="sg-adv">${esc(x.advice)}</span>
  <span class="sg-act">${act}</span>
</li>`;
    })
    .join("");
  const sugHtml = plan.items.length
    ? `<details class="sug" open><summary><span class="sug-t">建议排期</span><span class="sug-sum">手上 ${plan.items.length} 条，约 ${plan.totalDays} 个工作日，排到 <b>${plan.finish ? esc(md(plan.finish)) : "—"}</b>${plan.lateCount ? `；<b class="sug-bad">${plan.lateCount} 条赶不上截止</b>` : "，都赶得上"}</span>
  ${fillable.length ? btnHtml({ label: `赶得上的 ${fillable.length} 条填进 Meegle`, act: "meegle_schedule_all", arg: "all", confirm: `把 ${fillable.length} 条赶得上的需求的建议设计期填进 Meegle「UI/UX 设计」排期？只填排期，不发评论。`, tip: "只填赶得上截止的；赶不上的先决定往后排还是降级" }) : ""}</summary>
  <p class="sug-how">一个设计、按工作日排：截止早的先做，同一天截止的 AI 已出稿、研发已开工的在前；工作量按页面分流估（深度介入 2 天/页，降级、轻介入 0.5 天/页，AI 已出稿减半）；卡在 P0 上的按产品 ${ANSWER_DAYS} 个工作日内答复估。甘特图上的虚线框就是建议的设计期。</p>
  <ul class="sg-list">${sugRows}</ul></details>`
    : "";
  const tableHtml = `<section class="sched-view">
<div class="sv-bar"><div class="seg" role="group" aria-label="排期视图"><button type="button" data-sv="gantt">甘特图</button><button type="button" data-sv="table">表格</button></div>
<p class="gt-legend"><span><i class="lg-bar"></i>设计期</span><span><i class="lg-bar lg-later"></i>往后排（预估）</span><span><i class="lg-mk"></i>P0 清零 / 出稿 / 过稿</span><span><i class="lg-s"></i>研发开工</span><span><i class="lg-today"></i>今天</span><span><i class="lg-ghost"></i>建议设计期</span><span><i class="lg-iter"></i>迭代发版</span></p></div>
${ganttHtml}
<div class="tbl-wrap"><table class="tbl">
<thead><tr><th>需求</th><th>状态</th><th>分流</th><th>产品</th><th>关键截止</th><th class="r-num" data-tip="按页面分流估的还要投入的设计工作日">设计投入</th></tr></thead>
<tbody>${tbody || '<tr><td colspan="6" class="sv-empty">暂无需求</td></tr>'}</tbody></table></div></section>`;

  // 3) 左侧导航
  const n = (l: Lane) => cards.filter((c) => c.lane === l).length;
  const ICO = (d: string) => `<svg class="n-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const navItem = (route: string, icon: string, label: string, count?: number, hot = false) =>
    `<a href="#${route}" data-route="${route}">${icon}<span class="n-label">${label}</span>${count !== undefined ? `<span class="n-count${hot && count ? " hot" : ""}">${count}</span>` : ""}</a>`;
  const navHtml = `<p class="nav-h">工作台</p>
<a href="#all" data-route="all">${ICO('<rect x="3.5" y="4" width="5" height="16" rx="1.5"/><rect x="10.5" y="4" width="5" height="11" rx="1.5"/><rect x="17.5" y="4" width="3" height="7" rx="1.2"/>')}<span class="n-label">需求工作台</span>${n("me") ? `<span class="n-count hot" data-tip="轮到你 ${n("me")} 条">${n("me")}</span>` : ""}<span class="n-count">${total}</span></a>
<p class="nav-h">规划</p>
${navItem("schedule", ICO('<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>'), "迭代排期", rows.length)}
${navItem("projects", ICO('<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/><path d="M8 14h8"/>'), "项目", projectsHtml0.count, projectsHtml0.hot)}
${navItem("later", ICO('<path d="M4 12a8 8 0 1 0 2.3-5.6"/><path d="M4 4v4h4"/><path d="M12 8v4l3 2"/>'), "已往后排", later.length)}
${navItem("parked", laneIcon("parked", "n-ico"), "不需要设计", parked.length)}
${navItem("ds", ICO('<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><path d="M17 13.5v7M13.5 17h7"/>'), "设计系统待优化", dsOpen, !!dsPending)}
${navItem("handed", ICO('<circle cx="9" cy="8" r="3.5"/><path d="M3 20c.5-3.4 3-5.3 6-5.3"/><path d="M14 15h7M18 12l3 3-3 3"/>'), "已转出", handed.length)}
<button type="button" id="open-leave" data-tip="登记请假或公司放假，排期会跳过这些日子">${ICO('<path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5"/><path d="M12 7v5l3 2"/><path d="M17 3.5l4 4M21 3.5l-4 4"/>')}<span class="n-label">我的请假</span>${(() => { const t = todayYmd(); const n0 = (loadState().leaves ?? []).filter((l) => l.end >= t).length; return n0 ? `<span class="n-count">${n0}</span>` : ""; })()}</button>
<p class="nav-h">参考</p>
${navItem("stats", ICO('<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>'), "流水线指标")}
<button type="button" id="open-flow" data-tip="一条需求怎么走、AI 出稿、页面怎么分流、问题怎么分档">${ICO('<rect x="3" y="3.5" width="7" height="5" rx="1.3"/><rect x="14" y="15.5" width="7" height="5" rx="1.3"/><path d="M6.5 8.5v4.5a2 2 0 0 0 2 2h5.5"/>')}<span class="n-label">决策流程图</span></button>
${ledger ? `<a href="${esc(ledger)}" target="_blank" rel="noreferrer" class="n-ext">${ICO('<rect x="3.5" y="4" width="17" height="16" rx="2"/><path d="M3.5 9.5h17M9.5 9.5V20"/>')}<span class="n-label">台账</span><span class="ext">↗</span></a>` : ""}
${weekly ? `<a href="${esc(weekly)}" target="_blank" rel="noreferrer" class="n-ext">${ICO('<path d="M6 3.5h8l4 4V20a.5.5 0 0 1-.5.5h-11A.5.5 0 0 1 6 20Z"/><path d="M9 12h6M9 16h4"/>')}<span class="n-label">本周周报</span><span class="ext">↗</span></a>` : ""}`;

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>设计需求看板</title>
<script>try{const t=localStorage.getItem("board-theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch{}</script>
<style>${CSS}</style></head><body data-build="${BUILD}" data-mask="${mask ? "1" : "0"}" data-board-only="${BOARD_ONLY ? "1" : "0"}" data-as-me="${PM_AS_ME ? "1" : "0"}">
<div class="app">
<aside class="side">
  <div class="brand"><span class="logo">${laneIcon("ai", "logo-ico")}</span><div><b>设计助手</b><span>Design Desk</span></div></div>
  <nav class="nav" id="nav" aria-label="视图">${navHtml}</nav>
  <div class="side-foot">
    <button type="button" class="mask-btn" id="mask-toggle" aria-pressed="${mask}" data-tip="${mask ? "关掉脱敏，显示真实信息" : "截图、演示用：需求名、人名、问题、链接、截图都换成示例，操作停用"}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${mask ? '<path d="M3 3l18 18"/><path d="M10.6 5.1A10.4 10.4 0 0 1 12 5c5 0 9 4.5 10 7-.4 1-1.3 2.4-2.6 3.7M6.6 6.6C4.4 8 2.7 10.1 2 12c1 2.5 5 7 10 7 1.8 0 3.4-.6 4.8-1.4"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>' : '<path d="M2 12c1-2.5 5-7 10-7s9 4.5 10 7c-1 2.5-5 7-10 7S3 14.5 2 12Z"/><circle cx="12" cy="12" r="3"/>'}</svg>${mask ? "脱敏中" : "脱敏"}</button>
    <span class="theme" role="group" aria-label="外观"><button type="button" data-theme-set="system">跟随系统</button><button type="button" data-theme-set="light">浅色</button><button type="button" data-theme-set="dark">深色</button></span>
    ${testCount ? `<a class="side-link" href="${showTest ? "/" : "/?test=1"}">${showTest ? "隐藏" : "显示"}测试数据（${testCount}）</a>` : ""}
  </div>
</aside>
<div class="main" data-route="all">
  <header class="topbar">
    <div class="tb-title">
      <h1><span id="view-title">全部需求</span>${mask ? '<span class="mask-badge" data-tip="显示的是示例数据，真实需求、人名、链接、截图都已隐藏；操作已停用">脱敏中</span>' : ""}</h1>
      <div id="sum">${summary(cards)}</div>
    </div>
    <div class="tb-tools">
      <label class="search"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/></svg><input id="q" type="search" placeholder="搜索需求" autocomplete="off" aria-label="搜索需求"></label>
      <span class="updated" id="updated">${hm(new Date())} 更新</span>
      <button type="button" class="icon-btn" id="sync" aria-label="刷新：重新拉取 Meegle 等状态" data-tip="${esc(syncTip())}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16"/><path d="M20 20v-4h-4"/></svg></button>
    </div>
  </header>
  <main id="board">${lanes}${tableHtml}</main>
  <div id="parked">${projectsHtml0.html}${laterHtml}${parkedHtml}${handedHtml}${dsHtml}${statsHtml}</div>
  <p class="foot">开始出稿、发给产品这类要勾选和改问题的操作，按钮会跳到 Slack「设计助手」机器人的那条消息里做。网页上点的和 Slack 里点的是同一套逻辑，两边状态一致。</p>
</div>
</div>

<dialog id="dlg">
  <form method="dialog" id="dlg-form">
    <h3 id="dlg-title"></h3>
    <p id="dlg-sub"></p>
    <div id="dlg-body"></div>
    <textarea id="dlg-text" rows="8"></textarea>
    <div class="dlg-acts"><button type="button" class="btn" id="dlg-cancel">取消</button><button type="submit" class="btn primary" id="dlg-ok"></button></div>
  </form>
</dialog>
<dialog id="shots">
  <div class="shots-bar"><span id="shots-pos"></span><button type="button" class="btn" id="shots-close">关闭</button></div>
  <div id="shots-body"></div>
</dialog>
<dialog id="flow" aria-label="决策流程图">${FLOW_HTML}</dialog>
<dialog id="detail" aria-label="需求详情">
  <div class="sheet-bar"><button type="button" class="btn" id="detail-close">关闭</button></div>
  <div id="detail-body"></div>
</dialog>
<div id="toast" role="status"></div>
<script>${JS}</script>
</body></html>`;
}

const JS = `
const $ = (s) => document.querySelector(s);
// 悬停说明：鼠标停 0.25 秒显示，滚动、点击时收起
const tipBox = document.createElement("div"); tipBox.id = "tip"; tipBox.setAttribute("role", "tooltip"); document.body.appendChild(tipBox);
let tipEl = null, tipTimer;
function hideTip() { clearTimeout(tipTimer); tipEl = null; tipBox.className = ""; }
document.addEventListener("mouseover", (e) => {
  const el = e.target.closest("[data-tip]");
  if (el === tipEl) return;
  hideTip(); if (!el) return; tipEl = el;
  tipTimer = setTimeout(() => {
    const host = el.closest("dialog") || document.body;
    if (tipBox.parentNode !== host) host.appendChild(tipBox);
    tipBox.textContent = el.dataset.tip; tipBox.className = "show";
    const r = el.getBoundingClientRect(), w = tipBox.offsetWidth, h = tipBox.offsetHeight;
    const x = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 8));
    let y = r.bottom + 8; if (y + h > innerHeight - 8) y = r.top - h - 8;
    tipBox.style.left = x + "px"; tipBox.style.top = y + "px";
  }, 250);
});
document.addEventListener("scroll", hideTip, true);
document.addEventListener("mousedown", hideTip, true);
// 明暗切换：跟随系统 / 浅色 / 深色，记在本机浏览器
function applyTheme(t) {
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  for (const b of document.querySelectorAll("[data-theme-set]")) b.setAttribute("aria-pressed", String(b.dataset.themeSet === (t || "system")));
}
let theme = "system";
try { theme = localStorage.getItem("board-theme") || "system"; } catch {}
applyTheme(theme);
document.addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-theme-set]");
  if (!b) return;
  theme = b.dataset.themeSet;
  try { theme === "system" ? localStorage.removeItem("board-theme") : localStorage.setItem("board-theme", theme); } catch {}
  applyTheme(theme);
});
// 只用看板（CHAT=none）：发给产品、催一下时把文字复制下来，你自己用 Slack / 飞书发
const BOARD_ONLY = document.body.dataset.boardOnly === "1";
// 用你自己的 Slack 发（PM_CHANNEL=slack-as-me）：不用复制，确认后直接以你的名义发
const AS_ME = document.body.dataset.asMe === "1";
const COPY = BOARD_ONLY && !AS_ME;
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}
async function api(path, body) {
  const r = await fetch(path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", "x-board": "1" }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({ ok: false, msg: "服务没响应" }));
  if (!j.ok) throw new Error(j.msg || "失败了");
  return j;
}
let toastTimer;
function toast(msg, bad) {
  const t = $("#toast"); t.textContent = msg; t.className = "show" + (bad ? " bad" : "");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = ""), bad ? 6000 : 3500);
}
function busy() { return document.querySelector("dialog[open]") || document.querySelector("details.more[open]"); }
// ⋯ 菜单默认往上弹；上方放不下就往下弹
document.addEventListener("toggle", (ev) => {
  const d = ev.target;
  if (!(d instanceof HTMLDetailsElement) || !d.classList.contains("more") || !d.open) return;
  const m = d.querySelector(".menu");
  if (!m) return;
  m.classList.remove("down");
  if (m.closest(".c-acts") && m.getBoundingClientRect().top < 8) m.classList.add("down");
}, true);
async function refresh(force) {
  if (!force && busy()) return;
  try {
    const html = await (await fetch(location.href, { cache: "no-store" })).text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    if (doc.body.dataset.build && doc.body.dataset.build !== document.body.dataset.build) { location.reload(); return; }
    for (const id of ["sum", "board", "parked", "updated", "nav"]) document.getElementById(id).innerHTML = doc.getElementById(id).innerHTML;
    const keepLeft = $(".gt-scroll")?.scrollLeft;
    applyRoute(); applySearch();
    if (keepLeft !== undefined && $(".gt-scroll")) $(".gt-scroll").scrollLeft = keepLeft;
    applySv();
    if (detailId && $("#detail").open) renderDetail();
    restoreCards(); applyView(); tick();
  } catch {}
}

// 大卡：点小卡空白处打开，内容取小卡里的 template
let detailId = null;
function renderDetail() {
  const card = [...document.querySelectorAll(".card, .tpl-holder")].find((c) => c.dataset.id === detailId);
  if (!card) { $("#detail").close(); return; }
  const body = $("#detail-body"); body.innerHTML = "";
  body.appendChild(card.querySelector("template.detail").content.cloneNode(true));
}
function openDetail(id) {
  detailId = id; renderDetail();
  if (!$("#detail").open) { $("#detail").showModal(); $("#detail").scrollTop = 0; }
}
$("#detail-close").onclick = () => $("#detail").close();
// 我的请假
async function openLeave() {
  const box = document.createElement("div"); box.className = "form lv";
  const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const md = (d) => Number(d.slice(5, 7)) + "." + d.slice(8, 10);
  const render = async () => {
    const p = await api("/api/leaves");
    const rows = p.leaves.length
      ? '<ul class="lv-list">' + p.leaves.map((l) => '<li class="' + (l.past ? "past" : "") + '"><b>' + md(l.start) + (l.end !== l.start ? " ～ " + md(l.end) : "") + '</b><span>' + l.days + ' 个工作日' + (l.note ? " · " + esc(l.note) : "") + (l.past ? " · 已过" : "") + '</span><button type="button" class="c-detail" data-lv-del="' + l.id + '">删掉</button></li>').join("") + "</ul>"
      : '<p class="pp-cap">还没有登记请假。</p>';
    box.innerHTML = rows
      + '<div class="pp-row ss-row lv-add"><label>开始<input type="date" id="lv-start" value="' + p.today + '"></label><label>结束<input type="date" id="lv-end" value="' + p.today + '"></label></div>'
      + '<label>备注（可不填）<input id="lv-note" placeholder="例如：年假、公司团建、元旦放假" maxlength="40"></label>';
  };
  await render();
  openDlg({ title: "我的请假", sub: "登记请假或公司放假。建议排期、设置排期、往后排算工作日时都会跳过这些日子；不写 Meegle，也不发消息。", body: box, ok: "添加请假", rows: 1 }, async () => {
    const data = { start: $("#lv-start").value, end: $("#lv-end").value, note: $("#lv-note").value };
    if (!data.start || !data.end || data.end < data.start) throw new Error("结束日期要晚于开始日期");
    const j = await api("/api/act", { act: "leave_add", arg: "add", text: JSON.stringify(data) }); toast(j.msg);
  });
  $("#dlg-text").style.display = "none";
  box.addEventListener("click", async (e) => {
    const del = e.target.closest("[data-lv-del]");
    if (!del) return;
    try { const j = await api("/api/act", { act: "leave_del", arg: del.dataset.lvDel }); toast(j.msg); await render(); refresh(true); } catch (err) { toast(err.message, true); }
  });
}
document.addEventListener("click", (e) => { if (e.target.closest("#open-leave")) openLeave(); });
// 决策流程图（侧栏刷新会被替换，用事件委托）
document.addEventListener("click", (e) => { if (e.target.closest("#open-flow")) $("#flow").showModal(); });
// 视图：#all 全部 / #me #pm #ai #done 单列 / #schedule 迭代排期 / #later 已往后排 / #parked 不需要设计
const ROUTES = { all: "需求工作台", schedule: "迭代排期", projects: "项目", later: "已往后排", parked: "不需要设计", handed: "已转出", ds: "设计系统待优化", stats: "流水线指标" };
const LANES_F = ["all", "me", "pm", "ai", "done"];
let laneF = "all", iterF = "";
try { laneF = localStorage.getItem("lane-f") || "all"; iterF = localStorage.getItem("iter-f") || ""; } catch {}
function applyFilters() {
  laneF = "all";
  $(".main").dataset.lane = "all";
  const tabs = [...document.querySelectorAll("[data-iter-f]")];
  if (iterF && !tabs.some((b) => b.dataset.iterF === iterF)) iterF = "";
  for (const b of tabs) b.setAttribute("aria-pressed", String(b.dataset.iterF === iterF));
  for (const c of document.querySelectorAll(".lanes .card")) c.classList.toggle("iter-hide", !!iterF && c.dataset.iter !== iterF);
  // 数量跟着迭代筛选走
  const cnt = { all: 0, me: 0, pm: 0, ai: 0, done: 0 };
  for (const l of ["me", "pm", "ai", "done"]) {
    const n = [...document.querySelectorAll(".lanes .lane-" + l + " .card")].filter((c) => !c.classList.contains("iter-hide")).length;
    cnt[l] = n; cnt.all += n;
    const h = document.querySelector(".lanes .lane-" + l + " h2 .count"); if (h) h.textContent = n;
  }
  for (const b of document.querySelectorAll("[data-lane-n]")) b.textContent = cnt[b.dataset.laneN];
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-iter-f]");
  if (!b) return;
  iterF = b.dataset.iterF; try { localStorage.setItem("iter-f", iterF); } catch {}
  applyFilters();
});
function applyRoute() {
  // 旧地址 #me #pm #ai #done：转成工作台 + 状态筛选
  const h = location.hash.slice(1);
  if (["me", "pm", "ai", "done"].includes(h)) history.replaceState(null, "", "#all");
  const r = ROUTES[location.hash.slice(1)] ? location.hash.slice(1) : "all";
  $(".main").dataset.route = r;
  $("#view-title").textContent = ROUTES[r];
  document.title = ROUTES[r] + " · 设计助手";
  for (const a of document.querySelectorAll("#nav [data-route]")) a.toggleAttribute("aria-current", a.dataset.route === r);
  applyFilters();
}
window.addEventListener("hashchange", () => { applyRoute(); window.scrollTo(0, 0); });
const markScroll = () => $(".topbar")?.classList.toggle("scrolled", window.scrollY > 4);
window.addEventListener("scroll", markScroll, { passive: true });
markScroll();
applyRoute();
// 搜索：按需求名过滤卡片和表格行
function applySearch() {
  const q = ($("#q").value || "").trim().toLowerCase();
  for (const el of document.querySelectorAll(".card, .tbl .row, .sv-list li, .gt-row")) {
    const name = (el.querySelector("h3, .r-name, .lt-name, .gt-name")?.textContent || "").toLowerCase();
    el.classList.toggle("q-hide", !!q && !name.includes(q));
  }
}
$("#q").addEventListener("input", applySearch);
document.addEventListener("keydown", (e) => {
  if (e.key === "/" && !/input|textarea/i.test(document.activeElement.tagName) && !document.querySelector("dialog[open]")) { e.preventDefault(); $("#q").focus(); }
});
// 迭代排期：甘特图 / 表格，记在浏览器里；甘特图打开时滚到今天
let sv = "gantt";
try { sv = localStorage.getItem("sched-view") || "gantt"; } catch {}
let gtScrolled = false;
function applySv() {
  const v = $(".sched-view"); if (!v) return;
  v.dataset.sv = sv;
  for (const b of document.querySelectorAll("[data-sv]")) b.setAttribute("aria-pressed", String(b.dataset.sv === sv));
  const g = $(".gt-scroll"), gt = $(".gt");
  if (g && gt && $(".main").dataset.route === "schedule" && sv === "gantt" && !gtScrolled && g.clientWidth) {
    g.scrollLeft = Math.max(0, Number(gt.dataset.today) - g.clientWidth * 0.3);
    gtScrolled = true;
  }
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-sv]");
  if (b) { sv = b.dataset.sv; try { localStorage.setItem("sched-view", sv); } catch {} gtScrolled = false; applySv(); }
});
window.addEventListener("hashchange", () => { gtScrolled = false; applySv(); });
applySv();
// 迭代排期的表格行、甘特图的行：点开详情
document.addEventListener("click", (e) => {
  const row = e.target.closest(".tbl .row[data-detail], .gt-row[data-detail], .sg[data-detail], .sv-list li[data-detail]");
  if (row && !e.target.closest("button,a")) openDetail(row.dataset.detail);
});
$("#flow-close").onclick = () => $("#flow").close();
$("#flow").addEventListener("click", (e) => {
  if (e.target === $("#flow")) return $("#flow").close();
  const t = e.target.closest("[data-tab]");
  if (!t) return;
  for (const b of document.querySelectorAll("#flow .fl-tabs [data-tab]")) b.setAttribute("aria-selected", String(b.dataset.tab === t.dataset.tab));
  for (const p of document.querySelectorAll("#flow [data-pane]")) p.hidden = p.dataset.pane !== t.dataset.tab;
  $("#flow").scrollTop = 0;
});
$("#detail").addEventListener("close", () => { detailId = null; });
$("#detail").addEventListener("click", (e) => { if (e.target === $("#detail")) $("#detail").close(); });
document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const card = e.target.closest && e.target.closest(".card");
  if (card && e.target === card) { e.preventDefault(); toggleCard(card); }
});
// 原地展开：记住展开了哪些，刷新后保持
const openCards = new Set();
function toggleCard(card) {
  const on = !card.classList.contains("is-open");
  card.classList.toggle("is-open", on); card.setAttribute("aria-expanded", String(on));
  card.classList.remove("settled");
  if (on) setTimeout(() => card.classList.contains("is-open") && card.classList.add("settled"), 240);
  else for (const d of card.querySelectorAll("details.more[open]")) d.open = false;
  on ? openCards.add(card.dataset.id) : openCards.delete(card.dataset.id);
}
function restoreCards() {
  for (const c of document.querySelectorAll(".card")) if (openCards.has(c.dataset.id)) { c.classList.add("is-open", "settled"); c.setAttribute("aria-expanded", "true"); }
}
// 看板 / 列表，记在本机浏览器
let view = "board";
try { view = localStorage.getItem("board-view") || "board"; } catch {}
function applyView() {
  $("#board").classList.toggle("view-list", view === "list");
  for (const b of document.querySelectorAll("[data-view]")) b.setAttribute("aria-pressed", String(b.dataset.view === view));
}
function setView(v) { view = v; try { localStorage.setItem("board-view", v); } catch {} applyView(); }
applyView();
// 出稿中的计时每秒走一次
function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 3600) return Math.floor(s / 60) + " 分 " + String(s % 60).padStart(2, "0") + " 秒";
  if (s < 86400) return Math.floor(s / 3600) + " 小时 " + String(Math.floor((s % 3600) / 60)).padStart(2, "0") + " 分";
  return Math.floor(s / 86400) + " 天";
}
function tick() { for (const el of document.querySelectorAll("[data-live]")) el.textContent = fmtClock(Date.now() - Date.parse(el.dataset.live)); if (typeof markScroll === "function") markScroll(); }
setInterval(tick, 1000);
setInterval(() => refresh(false), 30000);

// 通用输入弹框
let dlgSubmit = null;
function openDlg({ title, sub, text, ok, placeholder, rows, body, noText }, onSubmit) {
  $("#dlg-title").textContent = title; $("#dlg-sub").textContent = sub || "";
  const bd = $("#dlg-body"); bd.innerHTML = ""; if (body) bd.appendChild(body);
  const ta = $("#dlg-text"); ta.style.display = ""; ta.value = text || ""; ta.placeholder = placeholder || ""; ta.rows = rows || 8;
  $("#dlg-ok").textContent = ok; $("#dlg-ok").disabled = false; dlgSubmit = onSubmit;
  if (noText) ta.style.display = "none";
  $("#dlg").showModal(); if (!noText) ta.focus(); else $("#dlg-ok").focus();
}
$("#dlg-cancel").onclick = () => $("#dlg").close();
// 顶栏刷新：马上轮询一次，后台只读拉 Meegle；转圈直到同步完，再刷新页面
let syncWatch;
async function watchSync(first) {
  clearTimeout(syncWatch);
  try {
    const st = await fetch("/api/sync-status", { headers: { "x-board": "1" } }).then((r) => r.json());
    const btn = $("#sync");
    if (btn) { btn.classList.toggle("is-spin", !!st.running); btn.dataset.tip = st.tip; }
    if (st.running) { syncWatch = setTimeout(() => watchSync(false), 3000); return; }
    if (!first) {
      await refresh(true);
      toast(st.last?.error ? "Meegle 没同步上：" + st.last.error : "Meegle 已同步" + (st.last?.failed ? "，" + st.last.failed + " 条没拉到" : ""), !!st.last?.error);
    }
  } catch {}
}
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("#sync");
  if (!btn || btn.classList.contains("is-spin")) return;
  btn.classList.add("is-spin");
  try { const j = await api("/api/act", { act: "refresh", arg: "all" }); toast(j.msg); await refresh(true); }
  catch (err) { toast(err.message, true); }
  watchSync(false);
});
watchSync(true);
/** 搜同事的下拉：输入姓名、拼音或邮箱；↑↓ 选、回车确定。onChoose 返回 true 时清空输入框（用来连续加人） */
function pickPeople(q, list, recent, onChoose, onInput) {
  const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  let items = [], cur = -1, seq = 0, tm;
  const draw = () => {
    list.hidden = !items.length; q.setAttribute("aria-expanded", String(!!items.length));
    list.innerHTML = items.map((x, i) => '<li role="option" data-i="' + i + '" class="' + (i === cur ? "on" : "") + '"><b>' + esc(x.name) + '</b><span>' + esc(x.email) + (x.title ? ' · ' + esc(x.title) : '') + '</span></li>').join("");
  };
  const choose = (x) => { items = []; draw(); if (onChoose(x)) { q.value = ""; q.focus(); } };
  q.addEventListener("input", () => {
    clearTimeout(tm);
    const v = q.value.trim();
    onInput?.(v);
    if (!v) { items = recent; cur = -1; draw(); return; }
    tm = setTimeout(async () => {
      const my = ++seq;
      try { const j = await api("/api/people?q=" + encodeURIComponent(v)); if (my === seq) { items = j.people || []; cur = items.length ? 0 : -1; draw(); } } catch {}
    }, 200);
  });
  q.addEventListener("focus", () => { if (!q.value.trim() && recent.length) { items = recent; cur = -1; draw(); } });
  q.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); if (cur >= 0 && items[cur]) choose(items[cur]); return; }
    if (!items.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); cur = (cur + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length; draw(); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); items = []; draw(); }
  });
  list.addEventListener("mousedown", (e) => { const li = e.target.closest("li"); if (li) { e.preventDefault(); choose(items[+li.dataset.i]); } });
  q.addEventListener("blur", () => setTimeout(() => { items = []; draw(); }, 100));
}
$("#dlg-form").onsubmit = async (e) => {
  e.preventDefault();
  if (!dlgSubmit) return;
  const okBtn = $("#dlg-ok"); okBtn.disabled = true;
  try { await dlgSubmit($("#dlg-text").value); $("#dlg").close(); } catch (err) { toast(err.message, true); }
  okBtn.disabled = false; refresh(true);
};

// 截图大图
function openShots(job, n, i) {
  const body = $("#shots-body"); body.innerHTML = "";
  for (let k = 0; k < n; k++) { const img = new Image(); img.src = "/shot?j=" + encodeURIComponent(job) + "&i=" + k; img.id = "shot-" + k; body.appendChild(img); }
  $("#shots-pos").textContent = "共 " + n + " 张，往下滚动看";
  $("#shots").showModal();
  requestAnimationFrame(() => document.getElementById("shot-" + i)?.scrollIntoView());
}
$("#shots-close").onclick = () => $("#shots").close();

document.addEventListener("click", async (ev) => {
  for (const d of document.querySelectorAll("details.more[open]")) if (!d.contains(ev.target)) d.open = false;
  if (ev.target.closest("#mask-toggle")) {
    const on = document.body.dataset.mask !== "1";
    document.cookie = "board_mask=" + (on ? "1" : "0") + "; path=/; max-age=31536000; samesite=strict";
    location.reload();
    return;
  }
  if (document.body.dataset.mask === "1" && ev.target.closest("[data-act],[data-dialog],.card a[href],#detail a[href],#parked a[href]")) {
    ev.preventDefault();
    toast("脱敏模式下不能操作，先关掉右上角的「脱敏中」");
    return;
  }
  const od = ev.target.closest("[data-open-detail]");
  if (od) { openDetail(od.closest(".card").dataset.id); return; }
  const vw = ev.target.closest("[data-view]");
  if (vw) { setView(vw.dataset.view); return; }
  const card = ev.target.closest(".card");
  if (card && !ev.target.closest("button,a,summary,details,input,textarea,[data-shot],.c-more")) { toggleCard(card); return; }
  const b = ev.target.closest("[data-act],[data-dialog],[data-shot]");
  if (!b || b.disabled || b.getAttribute("aria-disabled") === "true") return;
  const arg = b.dataset.arg;
  if (b.dataset.shot) return openShots(b.dataset.shot, Number(b.dataset.n), Number(b.dataset.i));
  if (b.dataset.dialog === "nudge") {
    b.disabled = true;
    try {
      const p = await api("/api/nudge?wid=" + encodeURIComponent(arg));
      openDlg({ title: "催一下 " + p.to, sub: AS_ME ? "话术可以改。确认后用你的 Slack 发给产品（以你的名义，要十几秒）。" : BOARD_ONLY ? "话术可以改。确认后复制下来，你自己发给产品。" : "确认后由机器人私信给产品，话术可以改。", text: p.text, ok: AS_ME ? "用我的 Slack 发" : BOARD_ONLY ? "复制并记为已催" : "发给 " + p.to, rows: 10 }, async (text) => {
        const copied = COPY && await copyText(text);
        if (AS_ME) toast("正在用你的 Slack 发…");
        const j = await api("/api/act", { act: "nudge", arg, text }); toast(COPY ? (copied ? "已复制，去聊天里发给 " + p.to : "已记为已催；没能自动复制，请手动复制对话框里的文字") : j.msg);
      });
    } catch (err) { toast(err.message, true); }
    b.disabled = false;
    return;
  }
  if (b.dataset.dialog === "draft") {
    b.disabled = true;
    try {
      const p = await api("/api/draft-plan?wid=" + encodeURIComponent(arg));
      const name = b.closest(".card")?.querySelector("h3")?.textContent || "";
      if (p.legacy) {
        openDlg({ title: "一键出稿", sub: name + "：这条是机器人上线前预审的，还没有页面清单。先重新预审（30 分钟内），结果一到就按默认勾选自动出稿，不用再点。", ok: "安排", placeholder: "给出稿 AI 的补充说明（可不填）", rows: 3 }, async (text) => {
          const j = await api("/api/act", { act: "draft", arg, text }); toast(j.msg);
        });
      } else {
        const box = document.createElement("div"); box.className = "plan";
        const add = (tag, cls, txt) => { const el = document.createElement(tag); if (cls) el.className = cls; el.textContent = txt; box.appendChild(el); return el; };
        add("div", "plan-h", p.onlyUnlocked ? "这次只出产品答复后解锁的页面" : "这次出这些页面");
        const ul = add("ul", "plan-list", "");
        for (const pg of p.pages) { const li = document.createElement("li"); li.textContent = pg.name; const s = document.createElement("span"); s.textContent = pg.how + (pg.variants > 1 ? " · 出 " + pg.variants + " 版对比" : ""); li.appendChild(s); ul.appendChild(li); }
        if (p.noDev.length) add("p", "plan-note", "不出（设计不介入，研发可自己出）：" + p.noDev.join("、"));
        if (p.blocked.length) add("p", "plan-note", "暂不能出：" + p.blocked.join("；"));
        if (p.skip.length) add("p", "plan-note", "不在出稿范围：" + p.skip.join("；"));
        openDlg({ title: "一键出稿", sub: name + " · 出完截图会出现在这张卡上。想换页面就去 Slack 自己勾选。", body: box, ok: "开始出稿（" + p.pages.length + " 页）", placeholder: "给出稿 AI 的补充说明（可不填）", rows: 3 }, async (text) => {
          const j = await api("/api/act", { act: "draft", arg, text }); toast(j.msg);
        });
      }
    } catch (err) { toast(err.message, true); }
    b.disabled = false;
    return;
  }
  if (b.dataset.dialog === "sendpm") {
    b.disabled = true;
    try {
      const p = await api("/api/sendpm?wid=" + encodeURIComponent(arg));
      openDlg({ title: "发给 " + p.to, sub: AS_ME ? "预审准备好的问题，可以删改。确认后用你的 Slack 私信产品（以你的名义发，要十几秒），产品直接在私信里回；之后每隔一阵读一次私信，回了会提示你核对。每段一个问题；【】里是 P0 标题，别改；「- 」开头的是选项；「建议：」是建议答案，到期没回按它处理；整段删掉就是不问这条。" : BOARD_ONLY ? "预审准备好的问题，可以删改。确认后复制下来，你自己用聊天发给产品；产品回你以后，在这张卡上点「记下答复」贴进来。每段一个问题；【】里是 P0 标题，记答复时要用，别改；「- 」开头的是选项；整段删掉就是不问这条。" : "预审准备好的问题，确认后机器人私信产品，带「逐条回复」表单。每段一个问题；【】里是 P0 标题，用来对上台账，别改；「- 」开头的是选项，可加可删；「建议：」是建议答案，产品 3 个工作日不回就按它处理，删掉这行就一直等产品答；整段删掉就是不问这条。不急的需求排进产品当天的汇总（10:30 / 16:30）一起发。", text: p.text, ok: AS_ME ? "用我的 Slack 发" : BOARD_ONLY ? "复制并记为已发" : "发给 " + p.to, rows: 14 }, async (text) => {
        const copied = COPY && await copyText(text);
        if (AS_ME) toast("正在用你的 Slack 发…");
        const j = await api("/api/act", { act: "sendpm", arg, text }); toast(COPY ? (copied ? "已复制，去聊天里发给 " + p.to : "已记为已发；没能自动复制，请手动复制对话框里的文字") : j.msg);
      });
    } catch (err) { toast(err.message, true); }
    b.disabled = false;
    return;
  }
  if (b.dataset.dialog === "answer") {
    b.disabled = true;
    try {
      if (AS_ME) toast("正在读你和产品的私信…");
      const p = await api("/api/answer?wid=" + encodeURIComponent(arg));
      openDlg({ title: "记下 " + p.to + " 的答复", sub: p.fromChat ? "下面「答：」后面是 AI 从你和产品的私信里读到的，核对、改好再记下；没读到的留空。记下后就能按答复出稿。" : "把产品的答复写在每段「答：」后面，没答的留空。正好是某个选项就写选项原文，后面可以接补充说明。记下后就能按答复出稿。", text: p.text, ok: "记下答复", rows: 16 }, async (text) => {
        const j = await api("/api/act", { act: "record_answer", arg, text }); toast(j.msg); await refresh(true);
      });
    } catch (err) { toast(err.message, true); }
    b.disabled = false;
    return;
  }
  if (b.dataset.dialog === "resend") {
    b.disabled = true;
    try {
      const p = await api("/api/resend?wid=" + encodeURIComponent(arg));
      openDlg({ title: "重新发给 " + p.to, sub: "机器人私信产品，带「逐条回复」表单。每段一个问题；【】里是 P0 标题，用来对上台账，别改；想给选项就加几行「- 选项」；整段删掉就是不问这条。", text: p.text, ok: "发给 " + p.to, rows: 14 }, async (text) => {
        const j = await api("/api/act", { act: "resend", arg, text }); toast(j.msg);
      });
    } catch (err) { toast(err.message, true); }
    b.disabled = false;
    return;
  }
  if (b.dataset.dialog === "link") {
    const name = b.closest(".card")?.querySelector("h3")?.textContent || "";
    const box = document.createElement("div"); box.className = "form";
    box.innerHTML = '<div class="seg"><label><input type="radio" name="lk-st" value="done" checked> 出完了，待快审</label><label><input type="radio" name="lk-st" value="running"> 还在出</label></div>'
      + '<label>分支<input id="lk-branch" placeholder="例如 claude/xxx-draft-1a2b3c" autocomplete="off"></label>'
      + '<label>worktree 路径（可不填）<input id="lk-wt" placeholder="~/Projects/design-system/.claude/worktrees/…" autocomplete="off"></label>'
      + '<label>分享页 / 预览链接（可不填）<input id="lk-url" placeholder="https://share.example.com/p/…" autocomplete="off"></label>';
    openDlg({ title: "关联已有的稿子", sub: name + " · 关联后和机器人出的稿一样：Slack 收到消息、台账改阶段、能快审和重出。分支正开在别的文件夹里时最好填上路径，重出才能接着改。", body: box, ok: "关联", placeholder: "一句话：出了哪些页、重点看哪里（可不填）", rows: 3 }, async (text) => {
      const data = { status: box.querySelector('input[name="lk-st"]:checked').value, branch: $("#lk-branch").value.trim(), worktree: $("#lk-wt").value.trim(), url: $("#lk-url").value.trim(), summary: text.trim() };
      if (!data.branch) throw new Error("填一下分支名");
      const j = await api("/api/act", { act: "link", arg, text: JSON.stringify(data) }); toast(j.msg);
    });
    setTimeout(() => $("#lk-branch").focus());
    return;
  }
  if (b.dataset.dialog === "linkdone") {
    openDlg({ title: "稿子出完了", sub: "写一句出了什么、重点看哪里；有分享页就把链接也贴上。", ok: "标记待快审", placeholder: "例如：5 个页面都出了，重点看详情页的两个方向 https://share.example.com/p/…", rows: 4 }, async (text) => {
      const j = await api("/api/act", { act: "link_done", arg, text }); toast(j.msg);
    });
    return;
  }
  if (b.dataset.dialog === "passreview") {
    b.disabled = true;
    try {
      const p = await api("/api/pass-plan?job=" + encodeURIComponent(arg));
      const box = document.createElement("div"); box.className = "form";
      box.innerHTML = p.meegleOk
        ? '<label class="pp-check"><input type="checkbox" id="pr-meegle"> 同时在 Meegle 完成「UI/UX 设计」节点</label><p class="pp-cap">有没填的必填项时不会点完成，Slack 会告诉你缺什么</p>'
        : '<p class="pp-cap">这条不在 Meegle 上，只改看板和台账</p>';
      openDlg({ title: "过稿通过 · " + p.name, sub: "三方过稿过了：卡片转成「已完成」，台账改「已完成」并记进周报。", body: box, ok: "过稿通过", noText: true }, async () => {
        const j = await api("/api/act", { act: "pass_review", arg, text: JSON.stringify({ meegle: !!$("#pr-meegle")?.checked }) }); toast(j.msg);
      });
    } catch (err) { toast(err.message, true); }
    b.disabled = false;
    return;
  }
  if (b.dataset.dialog === "changes") {
    openDlg({ title: "过稿要改", sub: "写下过稿会上的意见，出稿助手在原来的稿子上接着改，改完回到「待快审」。", ok: "按意见改", placeholder: "例如：研发说筛选要放到表头；产品要求批量操作加二次确认", rows: 5 }, async (text) => {
      const j = await api("/api/act", { act: "redo", arg, text }); toast(j.msg);
    });
    return;
  }
  if (b.dataset.dialog === "sharereview") {
    b.disabled = true;
    try {
      const p = await api("/api/review-share-plan?job=" + encodeURIComponent(arg));
      const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
      const box = document.createElement("div"); box.className = "form";
      box.innerHTML = '<label>发给谁<div class="chips" id="sr-to"></div><div class="ppl"><input id="sr-q" placeholder="加人：搜姓名或邮箱，比如研发" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="sr-list"><ul id="sr-list" class="ppl-list" role="listbox" hidden></ul></div></label>'
        + (p.noShare ? '<p class="pp-cap">这份稿子还没有分享页，可以先在 ⋯ 里生成分享页再发</p>' : '')
        + '<p class="pp-cap">私信内容（开头的「Hi，」会换成各自的名字）</p>';
      const to = [...(p.to || [])];
      const chips = box.querySelector("#sr-to");
      const drawTo = () => {
        chips.innerHTML = to.length ? to.map((x, i) => '<span class="chip">' + esc(x.name) + (x.title ? '<em>' + esc(x.title) + '</em>' : '') + '<button type="button" data-rm="' + i + '" aria-label="移除 ' + esc(x.name) + '">×</button></span>').join("") : '<span class="pp-cap">还没选人</span>';
      };
      drawTo();
      chips.addEventListener("click", (e) => { const r = e.target.closest("[data-rm]"); if (r) { to.splice(+r.dataset.rm, 1); drawTo(); } });
      openDlg({ title: "发给产品研发看 · " + p.name, sub: "确认后设计助手分别私信每个人，Slack 上不建群。", body: box, text: p.text, ok: "私信发出", rows: 7 }, async (text) => {
        if (!to.length) throw new Error("至少选一个人");
        const j = await api("/api/act", { act: "share_review", arg, text: JSON.stringify({ emails: to.map((x) => x.email), text }) }); toast(j.msg);
      });
      pickPeople(box.querySelector("#sr-q"), box.querySelector("#sr-list"), [], (x) => { if (!to.some((y) => y.email === x.email)) to.push(x); drawTo(); return true; });
    } catch (err) { toast(err.message, true); }
    b.disabled = false;
    return;
  }
  if (b.dataset.dialog === "handoff") {
    b.disabled = true;
    try {
      const p = await api("/api/handoff-plan?wid=" + encodeURIComponent(arg));
      const box = document.createElement("div"); box.className = "form";
      const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
      box.innerHTML =
        '<label>接手的设计师<div class="ppl"><input id="ho-q" placeholder="搜姓名或邮箱，如 zhang" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="ho-list"><input id="ho-email" type="hidden"><ul id="ho-list" class="ppl-list" role="listbox" hidden></ul></div></label>'
        + '<p class="ppl-pick" id="ho-pick" hidden></p>'
        + (p.meegleOk
          ? '<label class="pp-check"><input type="checkbox" id="ho-meegle" checked> Meegle 把「UI & UX」换成 TA（「UI/UX 设计」节点负责人跟着换）</label><label class="pp-check"><input type="checkbox" id="ho-comment" checked> 在 Meegle 评论说明一下，并 @TA</label>'
          : '<p class="pp-cap">这条不是 Meegle 上的需求，只私信交接信息</p>')
        + '<p class="pp-cap">私信给 TA 的交接信息（可以改，清空就不私信）</p>';
      openDlg({ title: "转给其他设计师 · " + p.name, sub: "确认后设计助手私信 TA 交接信息；卡片移到「已转出」，台账改暂停，以后不再预审、不再私信你这条。", body: box, text: p.text, ok: "确认转交", rows: 11 }, async (text) => {
        const data = { email: $("#ho-email").value.trim(), text, meegle: !!$("#ho-meegle")?.checked, comment: !!$("#ho-comment")?.checked };
        if (!data.email) throw new Error("从下拉里选一位设计师，或者填完整邮箱");
        const j = await api("/api/act", { act: "handoff", arg, text: JSON.stringify(data) }); toast(j.msg);
      });
      // 搜同事：输入姓名或邮箱，下拉里选；没输入时列出转过的人
      const q = $("#ho-q"), pick = $("#ho-pick"), email = $("#ho-email");
      const recent = (p.designers || []).map((d) => ({ name: d.name, email: d.email, title: "转过" }));
      pickPeople(q, $("#ho-list"), recent, (x) => {
        email.value = x.email; q.value = x.name;
        pick.hidden = false; pick.textContent = "转给 " + x.name + "（" + x.email + "）";
        const ta = document.querySelector("#dlg textarea");
        if (ta && !ta.dataset.named) { ta.value = ta.value.replace(/^Hi，/, "Hi " + x.name + "，"); ta.dataset.named = "1"; }
        return false;
      }, (v) => { email.value = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? v : ""; pick.hidden = true; });
      setTimeout(() => q.focus());
    } catch (err) { toast(err.message, true); }
    b.disabled = false;
    return;
  }
  if (b.dataset.dialog === "setsched") {
    b.disabled = true;
    try {
      const p = await api("/api/sched-plan?wid=" + encodeURIComponent(arg));
      const box = document.createElement("div"); box.className = "form pp";
      const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
      const md = (d) => Number(d.slice(5, 7)) + "." + d.slice(8, 10);
      box.innerHTML =
        '<div class="pp-sum"><div><span>按页面分流估</span><b>约 ' + p.effort + ' 个工作日</b><em>' + esc(p.effortText) + '</em></div>'
        + '<div><span>' + esc(p.deadlineLabel || "截止") + '</span><b>' + (p.deadline ? md(p.deadline) : "还没定") + '</b>' + (p.suggested ? '<em>建议排期：' + md(p.suggested.start) + '～' + md(p.suggested.end) + '</em>' : "") + '</div></div>'
        + '<div class="pp-row ss-row"><label>开始<input type="date" id="ss-start" value="' + p.start + '"></label><label>结束<input type="date" id="ss-end" value="' + p.end + '"></label></div>'
        + '<p class="ss-calc" id="ss-calc"></p>'
        + (p.meegleOk ? '<label class="pp-check"><input type="checkbox" id="ss-meegle" checked> 同时填进 Meegle「UI/UX 设计」排期</label>' : '<p class="pp-cap">这条不是 Meegle 上的需求，只记在看板上</p>')
        + (p.current ? '<button type="button" class="c-detail" id="ss-clear">清掉这条的排期</button>' : "");
      const calc = () => {
        const s = $("#ss-start").value, e = $("#ss-end").value, out = $("#ss-calc");
        if (!s || !e || e < s) { out.textContent = "结束日期要晚于开始日期"; out.className = "ss-calc bad"; return; }
        const off = new Set(p.leaveDates || []); let n = 0, lv = 0;
        for (let d = new Date(s + "T00:00:00Z"); d <= new Date(e + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1)) { const w = d.getUTCDay(); if (w && w !== 6) { if (off.has(d.toISOString().slice(0, 10))) lv++; else n++; } }
        let msg = "共 " + n + " 个工作日" + (lv ? "（已扣掉 " + lv + " 天请假）" : "");
        const warn = [];
        if (p.deadline) { const diff = Math.round((Date.parse(p.deadline) - Date.parse(e)) / 864e5); if (diff >= 0) msg += " · 离截止还有 " + diff + " 天"; else warn.push("比" + (p.deadlineLabel || "截止") + "晚 " + (-diff) + " 天"); }
        if (lv) warn.push("中间有 " + lv + " 天请假");
        // 和别的排期重叠：逐个算重叠的工作日
        for (const o of p.others || []) {
          const days = [];
          for (let d = new Date((s > o.start ? s : o.start) + "T00:00:00Z"); d <= new Date((e < o.end ? e : o.end) + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1)) { const w = d.getUTCDay(); if (w && w !== 6) days.push(d.toISOString().slice(0, 10)); }
          if (days.length) warn.push("和「" + o.name + "」重叠 " + md(days[0]) + (days.length > 1 ? "～" + md(days[days.length - 1]) : "") + "（" + days.length + " 天）");
        }
        out.className = "ss-calc" + (warn.length ? " bad" : "");
        out.innerHTML = "";
        out.append(msg);
        if (warn.length) { const w = document.createElement("span"); w.className = "ss-warn"; w.textContent = "▲ " + warn.join("；") + "。可以照样保存，看板上会标成冲突。"; out.append(w); }
      };
      openDlg({ title: (p.current ? "改排期 · " : "设置排期 · ") + p.name, sub: "给这条定设计期。建议排期会把你定的当固定安排，不再给它重新排日期。", body: box, ok: "保存排期", rows: 1 }, async () => {
        const data = { start: $("#ss-start").value, end: $("#ss-end").value, meegle: !!$("#ss-meegle")?.checked };
        if (!data.start || !data.end || data.end < data.start) throw new Error("结束日期要晚于开始日期");
        const j = await api("/api/act", { act: "set_schedule", arg, text: JSON.stringify(data) }); toast(j.msg);
      });
      $("#dlg-text").style.display = "none";
      box.addEventListener("input", calc); calc();
      $("#ss-clear")?.addEventListener("click", async () => {
        if (!confirm("清掉这条在看板上的排期？Meegle 上已经填的不会自动清。")) return;
        try { const j = await api("/api/act", { act: "set_schedule", arg, text: JSON.stringify({ clear: true }) }); toast(j.msg); $("#dlg").close(); refresh(true); } catch (err) { toast(err.message, true); }
      });
    } catch (err) { toast(err.message, true); }
    b.disabled = false;
    return;
  }
  if (b.dataset.dialog === "postpone") {
    b.disabled = true;
    try {
      const p = await api("/api/postpone-plan?wid=" + encodeURIComponent(arg) + (b.dataset.start ? "&start=" + b.dataset.start + "&end=" + b.dataset.end : ""));
      const box = document.createElement("div"); box.className = "form pp";
      const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
      box.innerHTML =
        '<div class="pp-sum"><div><span>你手上</span><b>' + p.loadCount + ' 条 · 约 ' + p.loadDays + ' 个工作日</b></div>'
        + '<div><span>这条要</span><b>约 ' + p.days + ' 个工作日</b><em>' + esc(p.effortText) + '</em></div></div>'
        + '<div class="pp-row"><label>预估开始<input type="date" id="pp-start" value="' + p.start + '"></label>'
        + '<label>预估结束<input type="date" id="pp-end" value="' + p.end + '"></label>'
        + '<label>排到迭代<input type="date" id="pp-to" value="' + p.to + '"></label></div>'
        + '<label class="pp-check"><input type="checkbox" id="pp-sch" checked> 填进 Meegle「UI/UX 设计」排期</label>'
        + '<label class="pp-check"><input type="checkbox" id="pp-cmt" checked> 在 Meegle 评论，并 @' + esc(p.pm || "产品") + '</label>'
        + '<p class="pp-cap">评论内容（可以改）</p>';
      openDlg({ title: "往后排 · " + p.name, sub: "排在你手上同期需求的后面估的，日期和评论都能改。确认后台账改「暂停」，Meegle 马上开始写，写好 Slack 告诉你。", body: box, text: p.comment, ok: "确认往后排", rows: 7 }, async (text) => {
        const data = { start: $("#pp-start").value, end: $("#pp-end").value, to: $("#pp-to").value, days: p.days, from: p.from || "", comment: text.trim(), meegleSchedule: $("#pp-sch").checked, meegleComment: $("#pp-cmt").checked };
        if (!data.start || !data.end || data.end < data.start) throw new Error("结束日期要晚于开始日期");
        const j = await api("/api/act", { act: "postpone", arg, text: JSON.stringify(data) }); toast(j.msg);
      });
    } catch (err) { toast(err.message, true); }
    b.disabled = false;
    return;
  }
  if (b.dataset.dialog === "redo") {
    const box = document.createElement("div");
    box.innerHTML = '<label class="pp-check" data-tip="勾了会记进预审准确度，每周复盘时看要不要改预审规则"><input type="checkbox" id="redo-missed"> 这是 PRD 没说清、预审也没问出来的问题</label>';
    if (b.dataset.note) {
      const prev = document.createElement("div"); prev.className = "redo-prev";
      const h = document.createElement("p"); h.className = "plan-h"; h.textContent = "之前的意见"; prev.appendChild(h);
      const ul = document.createElement("ul"); ul.className = "plan-list";
      for (const line of b.dataset.note.split("\\n")) { const li = document.createElement("li"); li.textContent = line; ul.appendChild(li); }
      prev.appendChild(ul); box.prepend(prev);
    }
    openDlg({ title: "重出", sub: "写一句意见，出稿助手会按意见改结构重出。", body: box, ok: "按意见重出", placeholder: "例如：列表改成按状态分组，详情放抽屉里", rows: 4 }, async (text) => {
      const j = await api("/api/act", { act: $("#redo-missed").checked ? "redo_missed" : "redo", arg, text }); toast(j.msg);
    });
    return;
  }
  if (b.dataset.act) {
    if (b.dataset.confirm && !confirm(b.dataset.confirm)) return;
    b.disabled = true;
    try { const j = await api("/api/act", { act: b.dataset.act, arg }); toast(j.msg); } catch (err) { toast(err.message, true); b.disabled = false; }
    refresh(true);
  }
});
`;

/** 深色配色，跟随系统和手动选深色共用 */
const DARK = `--bg:#161615;--panel:#1d1d1b;--card:#252523;--ink:#ecebe7;--sub:#a3a19b;--faint:#73716c;--line:#34332f;
--accent:#7d9bff;--accent-bg:#20294a;--warn:#f0b04a;--warn-bg:#3a2c12;--danger:#ff7a72;--danger-bg:#41201d;--calm:#b2bac6;--calm-bg:#2b2e33;--ok:#6fcf8f;--ok-bg:#1d3325;--mute:#8d8b85;--mute-bg:#2a2a27`;
const CSS = `
:root{--bg:#f6f5f2;--panel:#efede8;--card:#fff;--ink:#1d1d1b;--sub:#6b6a66;--faint:#9b9993;--line:#e4e1da;
--accent:#2f5bea;--accent-bg:#eaf0ff;--warn:#b26a00;--warn-bg:#fff3dc;--danger:#c4302b;--danger-bg:#ffe9e7;
--calm:#55606e;--calm-bg:#eef0f3;--ok:#2d7a46;--ok-bg:#e5f4ea;--mute:#8a8882;--mute-bg:#efeee9;color-scheme:light}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){${DARK};color-scheme:dark}}
:root[data-theme="dark"]{${DARK};color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif;-webkit-font-smoothing:antialiased}
a{color:inherit}
button{font:inherit;color:inherit}
.wrap{max-width:1480px;margin:0 auto;padding:32px 24px 48px}
.top{display:flex;justify-content:space-between;align-items:flex-end;gap:24px;flex-wrap:wrap;margin-bottom:28px}
h1{font-size:22px;font-weight:650;margin:0 0 8px;letter-spacing:.01em}
.sum{margin:0;font-size:15px;color:var(--sub)}.sum b{color:var(--ink);font-weight:650;font-size:17px;font-variant-numeric:tabular-nums}
.sum b.warn{color:var(--warn)}.sum .dot{margin:0 10px;color:var(--faint)}
.chase{margin:6px 0 0;font-size:13px;color:var(--warn)}
.link{background:none;border:0;padding:0;margin-left:10px;color:var(--warn);font-weight:600;text-decoration:underline;text-underline-offset:3px;cursor:pointer}
.tools{display:flex;gap:16px;align-items:center;flex-wrap:wrap;font-size:13px;color:var(--sub)}
.tools a{text-decoration:none;border-bottom:1px solid var(--line)}.tools a:hover{color:var(--ink);border-color:var(--ink)}
.updated{color:var(--faint)}
.lanes{display:grid;grid-template-columns:var(--cols);gap:14px;align-items:start}
.lane{background:var(--panel);border-radius:14px;padding:14px 12px 12px;min-width:0}
.lane.is-empty{background:none;border:1px dashed var(--line);padding:14px 12px}
.lane.is-empty .hint{margin-bottom:0}
.lane.is-empty h2{white-space:nowrap;font-size:13px}
.lane-me{background:color-mix(in srgb,var(--accent-bg) 55%,var(--panel))}
.lane h2{font-size:14px;font-weight:650;margin:0 4px;display:flex;align-items:center;gap:8px}
.count{font-size:12px;font-weight:600;color:var(--sub);background:var(--card);border-radius:10px;padding:0 8px;line-height:20px;font-variant-numeric:tabular-nums}
.hint{margin:2px 4px 12px;font-size:12px;color:var(--faint)}
.cards{display:flex;flex-direction:column;gap:10px}
.card{min-width:0}
.empty{margin:4px;padding:18px 8px;text-align:center;color:var(--faint);font-size:13px;border:1px dashed var(--line);border-radius:10px}
.card{background:var(--card);border-radius:12px;padding:14px 14px 12px 16px;border:1px solid var(--line);box-shadow:inset 3px 0 0 var(--tone),0 1px 2px rgba(0,0,0,.03);
display:flex;flex-direction:column;transition:border-color .15s,box-shadow .15s}
.card:hover{border-color:color-mix(in srgb,var(--tone) 35%,var(--line))}
.card header{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px}
.pill{font-size:12px;font-weight:600;color:var(--tone);background:var(--tone-bg);padding:1px 8px;border-radius:6px;white-space:nowrap}
.wait{font-size:12px;color:var(--tone);font-variant-numeric:tabular-nums;white-space:nowrap}
.t-calm .wait,.t-ok .wait,.t-mute .wait{color:var(--faint)}
.t-accent{--tone:var(--accent);--tone-bg:var(--accent-bg)}.t-warn{--tone:var(--warn);--tone-bg:var(--warn-bg)}
.t-danger{--tone:var(--danger);--tone-bg:var(--danger-bg)}.t-calm{--tone:var(--calm);--tone-bg:var(--calm-bg)}
.t-ok{--tone:var(--ok);--tone-bg:var(--ok-bg)}.t-mute{--tone:var(--mute);--tone-bg:var(--mute-bg)}
.t-warn .wait,.t-danger .wait{font-weight:600}
h3{font-size:15px;font-weight:620;margin:0;line-height:1.4;letter-spacing:.005em}
.one{margin:4px 0 0;color:var(--sub);font-size:13px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.shots{display:grid;grid-template-columns:repeat(2,1fr);gap:6px;margin-top:10px}
.shot{position:relative;padding:0;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--panel);cursor:zoom-in;aspect-ratio:16/10}
.shot-more{position:absolute;inset:0;display:grid;place-items:center;background:rgba(20,20,18,.45);color:#fff;font-size:15px;font-weight:650}
.shot img{width:100%;height:100%;object-fit:cover;object-position:top;display:block}
.shot:hover{border-color:var(--accent)}
.summary{margin:8px 0 0;font-size:13px;color:var(--sub);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.checks{margin:6px 0 0;display:flex;gap:6px;flex-wrap:wrap}.checks span{font-size:12px;color:var(--sub);background:var(--panel);border-radius:5px;padding:0 6px}
.p0{list-style:none;margin:10px 0 0;padding:0;display:flex;flex-direction:column;gap:4px}
.p0 li{font-size:13px;padding-left:14px;position:relative;line-height:1.45}
.p0 li::before{content:"";position:absolute;left:2px;top:.55em;width:6px;height:6px;border-radius:50%;border:1.5px solid var(--faint)}
.p0 li.answered::before{background:var(--ok);border-color:var(--ok)}
.p0 li.answered span{color:var(--sub)}
.p0 em{display:block;font-style:normal;color:var(--ok);font-size:12px}
.p0 .more-p0{color:var(--faint)}.p0 .more-p0::before{display:none}
.sched{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:10px;font-size:12px;color:var(--sub);font-variant-numeric:tabular-nums}
.tags{display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}
.iter-tag{font-size:12px;font-weight:650;color:var(--ink);border:1px solid var(--line);padding:0 7px;border-radius:6px;line-height:20px;font-variant-numeric:tabular-nums;white-space:nowrap}
.iter-tag.none{font-weight:400;color:var(--faint);border-style:dashed}
.sched .my{color:var(--accent)}
.mk{font-size:12px;font-weight:550;padding:1px 8px;border-radius:5px;background:var(--panel);color:var(--sub);white-space:nowrap}
.mk.past{background:var(--danger-bg);color:var(--danger)}
.mk.today{background:var(--warn-bg);color:var(--warn)}
.mk.soon{background:var(--accent-bg);color:var(--accent)}
.extra{margin:8px 0 0;font-size:12px;color:var(--warn)}
.ov-main td{line-height:1.6}.ov-main td ul{margin:4px 0 0;padding-left:18px}.ov-main th{white-space:nowrap;vertical-align:top}
.ov-verdict{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;font-weight:600;cursor:help}.ov-verdict.v-ok{color:var(--ok);background:var(--ok-bg)}.ov-verdict.v-warn{color:var(--warn);background:var(--warn-bg)}.ov-verdict.v-danger{color:var(--danger);background:var(--danger-bg)}
.ov-alt{display:block;margin-top:4px;font-size:13px;color:var(--sub)}
.ov-pages{width:100%;margin:12px 0 0;border-collapse:collapse;font-size:13px}.ov-pages th{text-align:left;font-weight:600;color:var(--sub);padding:6px 8px;border-bottom:1px solid var(--line)}.ov-pages td{padding:8px;border-bottom:1px solid var(--line);vertical-align:top;line-height:1.5}
.ov-more{margin-top:10px}.ov-more summary{cursor:pointer;color:var(--sub);font-size:13px}
.c-todo{display:inline-flex;align-items:center;gap:4px;margin:8px 0 0;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;color:var(--warn);background:var(--warn-bg)}.c-todo::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}
.d-todo{margin:4px 0 12px;padding-left:18px;font-size:13px;color:var(--warn)}.d-todo li{margin:2px 0}
.next{margin:10px 0 0;font-size:12px;color:var(--faint);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hint-line{margin:10px 0 0;font-size:12px;color:var(--sub);line-height:1.5;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden;cursor:help}
.acts{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:auto;padding-top:12px}
.btn{display:inline-flex;align-items:center;gap:3px;height:30px;padding:0 12px;border-radius:8px;border:1px solid var(--line);background:var(--card);
font-size:13px;font-weight:550;text-decoration:none;cursor:pointer;white-space:nowrap;transition:background .12s,border-color .12s}
.btn:hover{border-color:var(--faint)}
.btn.primary{background:var(--tone,var(--accent));border-color:transparent;color:#fff}
.btn.primary:hover{filter:brightness(1.08)}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .btn.primary{color:#111}}
:root[data-theme="dark"] .btn.primary{color:#111}
.theme{display:inline-flex;background:var(--panel);border-radius:8px;padding:2px;gap:2px}
.theme button{border:0;background:none;padding:3px 9px;border-radius:6px;font-size:12px;color:var(--sub);cursor:pointer}
.theme button:hover{color:var(--ink)}
.theme button[aria-pressed="true"]{background:var(--card);color:var(--ink);box-shadow:0 1px 2px rgba(0,0,0,.08)}
.btn:disabled{opacity:.5;cursor:default}
.ext{font-size:11px;opacity:.7}
.more{position:relative;margin-left:auto}
.more summary{list-style:none;width:30px;height:30px;display:grid;place-items:center;border-radius:8px;cursor:pointer;color:var(--sub);font-weight:700;letter-spacing:1px}
.more summary::-webkit-details-marker{display:none}
.more summary:hover,.more[open] summary{background:var(--panel)}
.menu{position:absolute;right:0;top:34px;z-index:5;min-width:190px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:4px;
box-shadow:0 8px 24px rgba(0,0,0,.12);display:flex;flex-direction:column}
.item{display:block;text-align:left;background:none;border:0;padding:7px 10px;border-radius:6px;font-size:13px;cursor:pointer;text-decoration:none;white-space:nowrap}
.item:hover{background:var(--panel)}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.chip{display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 4px 0 10px;border-radius:13px;background:var(--panel);font-size:12.5px;font-weight:500}
.chip em{font-style:normal;color:var(--sub);font-weight:400}
.chip button{border:0;background:none;width:20px;height:20px;border-radius:10px;cursor:pointer;color:var(--sub);font-size:14px;line-height:1}
.chip button:hover{background:var(--line)}
.ppl{position:relative;margin-top:6px}.ppl input{width:100%}
.ppl-list{position:absolute;left:0;right:0;top:calc(100% + 4px);z-index:10;margin:0;padding:4px;list-style:none;background:var(--card);border:1px solid var(--line);border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.12);max-height:260px;overflow:auto}
.ppl-list li{display:flex;flex-direction:column;gap:1px;padding:7px 10px;border-radius:6px;cursor:pointer}
.ppl-list li b{font-size:13px;font-weight:600}.ppl-list li span{font-size:12px;color:var(--sub);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ppl-list li.on,.ppl-list li:hover{background:var(--panel)}
.ppl-pick{margin:-4px 0 0;font-size:12px;color:var(--ok, var(--sub))}
.m-group{display:flex;flex-direction:column}.m-group+.m-group{border-top:1px solid var(--line);margin-top:4px;padding-top:4px}
.m-head{margin:0;padding:4px 10px 1px;font-size:11px;color:var(--faint);font-weight:500}.item:disabled{color:var(--faint);cursor:default;background:none}
.card footer{display:flex;justify-content:space-between;align-items:center;margin-top:12px;gap:8px}
.card footer .steps{cursor:help}
.steps{display:flex;gap:3px}
.steps i{width:14px;height:4px;border-radius:2px;background:var(--line)}
.steps i.done{background:color-mix(in srgb,var(--tone) 45%,var(--line))}
.steps i.now{background:var(--tone)}
.meta{display:flex;gap:8px;font-size:12px;color:var(--faint);white-space:nowrap;overflow:hidden;min-width:0}
.meta span{overflow:hidden;text-overflow:ellipsis}
.pm{color:var(--sub)}
.card nav{display:flex;gap:14px;flex-wrap:wrap;margin-top:10px;padding-top:9px;border-top:1px solid var(--line)}
.card nav a{font-size:12px;color:var(--sub);text-decoration:none}.card nav a:hover{color:var(--accent)}
.parked{margin-top:20px;color:var(--sub);font-size:13px}.parked summary{cursor:pointer}
.parked ul{margin:8px 0 0;padding-left:0;list-style:none;display:flex;flex-direction:column;gap:6px}
.parked li{display:flex;align-items:center;gap:12px}.parked .btn{height:26px;font-size:12px}
.foot{margin-top:28px;font-size:12px;color:var(--faint);max-width:760px}
dialog{border:0;border-radius:14px;padding:0;background:var(--card);color:var(--ink);box-shadow:0 20px 60px rgba(0,0,0,.25)}
dialog::backdrop{background:rgba(20,20,18,.35)}
#dlg{width:min(560px,calc(100vw - 32px))}
#dlg form{padding:20px}
#dlg h3{font-size:16px;margin:0}
#dlg p{margin:4px 0 12px;color:var(--sub);font-size:13px}
#dlg textarea{width:100%;font:13.5px/1.6 inherit;font-family:inherit;color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:10px 12px;resize:vertical}
#dlg textarea:focus{outline:2px solid var(--accent);outline-offset:-1px}
.form{display:flex;flex-direction:column;gap:10px;margin:-2px 0 12px;font-size:12.5px;color:var(--sub)}
.form label{display:flex;flex-direction:column;gap:4px}
.form input:not([type]),.form input[id]{font:13px inherit;font-family:inherit;color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:7px;padding:7px 10px}
.form input[id]:focus{outline:2px solid var(--accent);outline-offset:-1px}
.seg{display:flex;gap:16px;color:var(--ink)}.seg label{flex-direction:row;align-items:center;gap:5px;cursor:pointer}
.plan{margin:-4px 0 12px;font-size:13px}
.plan-h{font-weight:600;margin-bottom:6px}
.plan-list{margin:0 0 8px;padding:0;list-style:none;display:flex;flex-direction:column;gap:4px}
.plan-list li{padding:6px 10px;background:var(--bg);border-radius:7px}
.plan-list span{display:block;font-size:12px;color:var(--sub)}
.plan-note{margin:4px 0 0!important;font-size:12px!important;color:var(--faint)!important}
.dlg-acts{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
#dlg .btn.primary{--tone:var(--accent)}
#shots{width:min(1200px,calc(100vw - 32px));max-height:calc(100vh - 48px)}
.shots-bar{position:sticky;top:0;display:flex;justify-content:space-between;align-items:center;padding:10px 14px;background:var(--card);border-bottom:1px solid var(--line);font-size:13px;color:var(--sub)}
#shots-body{padding:14px;display:flex;flex-direction:column;gap:14px}
#shots-body img{width:100%;border-radius:8px;border:1px solid var(--line)}
.card{cursor:pointer}
.card:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.card h3{cursor:inherit}
.card .sched .pm{margin-left:auto;font-size:12px;color:var(--faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#detail{margin:0 0 0 auto;width:min(480px,100vw);max-width:100vw;height:100dvh;max-height:100dvh;border-radius:16px 0 0 16px;overflow:auto;box-shadow:-12px 0 40px rgba(0,0,0,.16)}
#detail[open]{animation:sheet-in .2s ease-out}
@keyframes sheet-in{from{transform:translateX(28px);opacity:0}to{transform:none;opacity:1}}
.sheet-bar{position:sticky;top:0;z-index:2;display:flex;justify-content:flex-end;padding:12px 14px 4px;background:var(--card)}
.sheet-bar .btn{height:28px;font-size:12.5px}
.d-wrap{padding:0 24px 32px}
.d-head{display:flex;justify-content:space-between;align-items:center;gap:8px}
.d-title{font-size:19px;font-weight:650;margin:12px 0 6px;line-height:1.35}
.d-one{margin:0;color:var(--sub);font-size:13.5px;line-height:1.65}
.d-meta{margin:6px 0 0;font-size:12px;color:var(--faint)}
.d-steps{display:flex;gap:4px;list-style:none;padding:0;margin:18px 0 0}
.d-steps li{flex:1;font-size:11.5px;color:var(--faint);padding-top:7px;border-top:3px solid var(--line);text-align:center;white-space:nowrap}
.d-steps li.done{border-color:color-mix(in srgb,var(--tone) 45%,var(--line));color:var(--sub)}
.d-steps li.now{border-color:var(--tone);color:var(--tone);font-weight:600}
.d-sec{margin-top:20px;padding-top:16px;border-top:1px solid var(--line)}
.d-sec h4{margin:0 0 10px;font-size:12px;font-weight:600;color:var(--faint)}
.d-sec p{margin:0 0 8px;font-size:13.5px;line-height:1.65}
.d-hint{color:var(--sub)}
.d-label{margin:12px 0 4px!important;font-size:12px!important;color:var(--faint)}
.d-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px!important;color:var(--faint);word-break:break-all}
.d-wrap .acts{margin-top:4px;padding-top:4px}
.d-more{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.d-more .m-group{flex-direction:row;flex-wrap:wrap;align-items:center;gap:6px;width:100%}.d-more .m-group+.m-group{margin-top:2px;padding-top:6px}.d-more .m-head{padding:0;width:64px;flex:none}
.d-more .btn{height:28px;font-size:12.5px;font-weight:500;color:var(--sub)}
.d-shots{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:4px}
.d-table{width:100%;border-collapse:collapse;font-size:13px}
.d-table th{text-align:left;font-weight:500;color:var(--sub);padding:7px 0;width:92px;vertical-align:top}
.d-table td{padding:7px 0;font-variant-numeric:tabular-nums}
.d-table td .mk{margin-left:6px}
.d-table tr+tr th,.d-table tr+tr td{border-top:1px solid var(--line)}
.d-links{display:flex;flex-wrap:wrap;gap:8px}
.d-links a{display:inline-flex;gap:3px;font-size:13px;text-decoration:none;padding:5px 10px;border:1px solid var(--line);border-radius:8px}
.d-links a:hover{border-color:var(--accent);color:var(--accent)}
@media (max-width:700px){#detail{border-radius:0}.d-wrap{padding:0 16px 28px}.d-steps li{font-size:10.5px}}
.tool-btn{background:none;border:0;padding:0;font-size:13px;color:var(--ink);font-weight:600;border-bottom:1px solid var(--ink);cursor:pointer}
#flow{width:min(980px,calc(100vw - 32px));max-width:100vw;max-height:calc(100dvh - 48px);overflow:auto}
.fl-bar{position:sticky;top:0;z-index:2;display:flex;justify-content:space-between;align-items:center;gap:12px;padding:14px 20px;background:var(--card);border-bottom:1px solid var(--line)}
.fl-tabs{display:inline-flex;background:var(--panel);border-radius:9px;padding:3px;gap:2px;flex-wrap:wrap}
.fl-tabs button{border:0;background:none;padding:5px 12px;border-radius:7px;font-size:13px;color:var(--sub);cursor:pointer}
.fl-tabs button[aria-selected="true"]{background:var(--card);color:var(--ink);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.fl-pane{padding:18px 24px 28px}
.fl-lead{margin:0 0 14px;font-size:14px;color:var(--sub);line-height:1.6}.fl-lead b{color:var(--ink)}
.fl-legend{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:16px;font-size:12px;color:var(--faint)}
.who{display:inline-block;font-size:11.5px;font-weight:600;padding:0 7px;border-radius:5px;line-height:19px;white-space:nowrap}
.w-auto{background:var(--calm-bg);color:var(--calm)}.w-me{background:var(--accent-bg);color:var(--accent)}
.w-ai{background:var(--ok-bg);color:var(--ok)}.w-pm{background:var(--warn-bg);color:var(--warn)}
.flow{list-style:none;margin:0;padding:0;position:relative}
.flow li{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr);column-gap:28px;row-gap:6px;position:relative;padding-bottom:22px}
.flow li::before{content:"";position:absolute;left:18px;top:0;bottom:0;width:2px;background:var(--line)}
.flow li.f-end::before{display:none}
.f-main{grid-column:1;position:relative;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px;font-size:13.5px;line-height:1.5}
.f-main b{font-weight:600}.f-main .who{margin-right:8px}
.f-main p{margin:4px 0 0;font-size:12.5px;color:var(--sub);line-height:1.6}
.f-dec .f-main{border-color:color-mix(in srgb,var(--warn) 45%,var(--line));background:color-mix(in srgb,var(--warn-bg) 55%,var(--card))}
.f-dec .f-main::before{content:"◇";color:var(--warn);margin-right:6px;font-weight:700}
.f-yes{position:absolute;left:24px;bottom:-19px;font-size:11.5px;color:var(--ok);font-weight:600;background:var(--card);padding:0 4px}
.f-branch{grid-column:2;align-self:center;position:relative;font-size:12.5px;color:var(--sub);line-height:1.55;padding-left:16px}
.f-branch::before{content:"";position:absolute;left:-28px;top:50%;width:36px;border-top:2px dashed var(--line)}
.f-no{display:inline-block;margin-right:6px;font-size:11.5px;font-weight:600;color:var(--danger);background:var(--danger-bg);border-radius:5px;padding:0 6px}
.f-note{color:var(--faint);font-size:12px}.f-note::before{border-top-style:dotted}
.fl-dia-mini{color:var(--warn)}
.fl-tabs .tab-ai{color:var(--ok);font-weight:600}
.fl-tabs .tab-ai[aria-selected="true"]{color:var(--ok)}
/* 流转图里的 AI 区 */
.flow li.f-ai-head{display:block;padding:6px 0 0;margin-top:2px}
.flow li.f-ai-head::before{display:none}
.ai-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;padding:12px 16px 4px;border-radius:14px 14px 0 0;background:color-mix(in srgb,var(--ok-bg) 80%,var(--card));border:1px solid color-mix(in srgb,var(--ok) 30%,var(--line));border-bottom:0}
.ai-head b{font-size:15px;color:var(--ok)}
.ai-head span{font-size:12.5px;color:var(--sub)}
.ai-more{margin-left:auto;background:none;border:0;padding:0;font-size:12.5px;color:var(--ok);font-weight:600;cursor:pointer}
.ai-more:hover{text-decoration:underline;text-underline-offset:3px}
.flow li.f-ai{background:color-mix(in srgb,var(--ok-bg) 80%,var(--card));border-left:1px solid color-mix(in srgb,var(--ok) 30%,var(--line));border-right:1px solid color-mix(in srgb,var(--ok) 30%,var(--line));padding:8px 16px 22px}
.flow li.f-ai::before{left:34px;background:color-mix(in srgb,var(--ok) 35%,var(--line))}
.flow li.f-ai-last{border-bottom:1px solid color-mix(in srgb,var(--ok) 30%,var(--line));border-radius:0 0 14px 14px;margin-bottom:22px;padding-bottom:16px}
.flow li.f-ai-last::before{bottom:-22px}
.f-ai-core .f-main{border-color:color-mix(in srgb,var(--ok) 55%,var(--line));box-shadow:0 0 0 3px color-mix(in srgb,var(--ok) 14%,transparent)}
.f-ai-core .f-main b{font-size:15px}
.ai-chain{list-style:none;padding:0;margin:8px 0 2px;display:flex;flex-wrap:wrap;gap:4px 0}
.ai-chain li{font-size:12px;color:var(--ok);background:var(--ok-bg);border-radius:5px;padding:1px 7px;display:flex;align-items:center}
.ai-chain li+li::before{content:"→";color:var(--faint);margin:0 5px 0 -2px;font-size:11px}
.ai-chain li+li{margin-left:4px}
.f-loop{display:inline-block;margin-right:6px;font-size:11.5px;font-weight:600;color:var(--ok);background:var(--ok-bg);border-radius:5px;padding:0 6px}
/* AI 出稿专页 */
.ai-hero{border-radius:14px;padding:20px 22px;background:color-mix(in srgb,var(--ok-bg) 85%,var(--card));border:1px solid color-mix(in srgb,var(--ok) 25%,var(--line));margin-bottom:22px}
.ai-kicker{margin:0;font-size:12px;font-weight:700;color:var(--ok)}
.ai-hero h3{margin:6px 0 8px;font-size:20px;line-height:1.35}
.ai-hero p:last-child{margin:0;font-size:13.5px;color:var(--sub);line-height:1.7}
.ai-h{margin:22px 0 10px;font-size:13px}
.ai-entries,.ai-you{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:8px}
.ai-entries div,.ai-you div{border:1px solid var(--line);border-radius:10px;padding:12px 13px;display:flex;flex-direction:column}
.ai-entries b,.ai-you b{font-size:13.5px}
.ai-entries p,.ai-you p{margin:4px 0 8px;font-size:12.5px;color:var(--sub);line-height:1.55;flex:1}
.ai-entries span{font-size:11.5px;color:var(--faint)}
.ai-entries div:first-child{border-color:color-mix(in srgb,var(--ok) 45%,var(--line));background:color-mix(in srgb,var(--ok-bg) 50%,var(--card))}
.ai-steps{list-style:none;counter-reset:s;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:8px}
.ai-steps li{counter-increment:s;border-radius:10px;padding:12px 13px;background:var(--panel)}
.ai-steps li::before{content:counter(s);display:inline-grid;place-items:center;width:20px;height:20px;border-radius:50%;background:var(--ok);color:var(--card);font-size:11.5px;font-weight:700;margin-bottom:6px}
.ai-steps b{display:block;font-size:13.5px}
.ai-steps p{margin:4px 0 0;font-size:12.5px;color:var(--sub);line-height:1.55}
.ai-guard{margin:0;padding-left:18px;font-size:12.5px;color:var(--sub);line-height:1.85}
.tri{display:grid;grid-template-columns:72px repeat(2,minmax(0,1fr));gap:8px;margin-bottom:20px}
.tri-col{text-align:center;font-size:12.5px;font-weight:600;color:var(--sub);padding:4px}
.tri-row{display:flex;flex-direction:column;justify-content:center;font-size:12px;color:var(--sub);line-height:1.5}.tri-row b{font-size:14px;color:var(--ink)}
.tri-cell{border-radius:12px;padding:14px 16px;border:1px solid var(--line)}
.tri-cell b{font-size:15px}.tri-cell p{margin:6px 0 10px;font-size:13px;color:var(--sub);line-height:1.6}
.tri-cell span{font-size:12px;font-variant-numeric:tabular-nums}
.c-deep{background:var(--danger-bg);border-color:transparent}.c-deep b,.c-deep span{color:var(--danger)}
.c-light{background:var(--accent-bg);border-color:transparent}.c-light b,.c-light span{color:var(--accent)}
.c-down{background:var(--warn-bg);border-color:transparent}.c-down b,.c-down span{color:var(--warn)}
.c-none{background:var(--panel)}.c-none span{color:var(--sub)}
.tri-defs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}
.tri-defs h4,.g-rules h4{margin:0 0 6px;font-size:12.5px}.tri-defs p{margin:0;font-size:12.5px;color:var(--sub);line-height:1.65}
.grade{display:flex;flex-direction:column;gap:8px;margin-bottom:16px}
.g-row{display:grid;grid-template-columns:88px minmax(0,1fr) 200px;gap:14px;align-items:center;border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.g-row b{font-size:13.5px}.g-row p{margin:3px 0 0;font-size:12.5px;color:var(--sub);line-height:1.6}
.g-tag{justify-self:start;font-size:12px;font-weight:700;padding:2px 9px;border-radius:6px}
.g-p0 .g-tag{background:var(--danger-bg);color:var(--danger)}.g-p1 .g-tag{background:var(--warn-bg);color:var(--warn)}
.g-p2 .g-tag{background:var(--accent-bg);color:var(--accent)}.g-dev .g-tag{background:var(--calm-bg);color:var(--calm)}
.g-do{font-size:12.5px;color:var(--ink);font-weight:500}
.g-rules{margin:0;padding-left:18px;font-size:12.5px;color:var(--sub);line-height:1.8}
@media (max-width:760px){.flow li{grid-template-columns:minmax(0,1fr)}.f-yes{position:static;display:inline-block;margin-left:8px;padding:0 6px;border-radius:5px;background:var(--ok-bg)}.f-yes::before{content:"↓ "}.f-branch{grid-column:1;margin-left:36px;padding-left:12px}.f-branch::before{left:-18px;width:14px}
.tri-defs{grid-template-columns:1fr}.g-row{grid-template-columns:1fr}.fl-pane{padding:16px}.fl-bar{padding:12px 16px}}
/* 进行中的动画；系统开了「减少动态效果」就停 */
.pill.is-busy{display:inline-flex;align-items:center;gap:5px}
.spin{display:inline-block;width:10px;height:10px;border-radius:50%;border:1.6px solid var(--ok);border-right-color:transparent;animation:spin .75s linear infinite;flex:none}
.btn .spin{margin-right:5px;border-color:var(--sub);border-right-color:transparent}
.btn.is-spin[aria-disabled="true"]::before{display:none}
.pulse{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--calm);animation:pulse 1.6s ease-in-out infinite;flex:none}
.card{position:relative}
.card.is-running{border-color:color-mix(in srgb,var(--ok) 35%,var(--line))}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes pulse{0%,100%{opacity:.35;transform:scale(.85)}50%{opacity:1;transform:scale(1)}}
@media (prefers-reduced-motion:reduce){.spin,.pulse,}
/* ===== 参考 Agent Inbox：一块底、白卡、颜色只留给状态 ===== */
.t-run{--tone:var(--accent);--tone-bg:var(--accent-bg)}
.t-accent{--tone:var(--warn);--tone-bg:var(--warn-bg)}
.shell{background:var(--panel);border-radius:18px;padding:10px 12px 14px}
.shell-head{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:4px 6px 10px}
.crumb{margin:0;font-size:13.5px;color:var(--faint);display:flex;gap:8px;align-items:center}.crumb b{color:var(--ink);font-weight:600}
.seg{display:inline-flex;background:color-mix(in srgb,var(--ink) 6%,transparent);border-radius:9px;padding:3px;gap:2px}
.seg button{border:0;background:none;padding:4px 12px;border-radius:7px;font-size:12.5px;color:var(--sub);cursor:pointer}
.seg button[aria-pressed="true"]{background:var(--card);color:var(--ink);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.lanes{gap:10px}
.lane,.lane.is-empty{background:none;border:0;padding:0;border-radius:0}
.lane h2{margin:0 4px 8px;font-size:13.5px;font-weight:600;gap:7px;cursor:default}
.l-ico{width:15px;height:15px;flex:none}
.lane-me .l-ico{color:var(--warn)}.lane-pm .l-ico{color:var(--calm)}.lane-ai .l-ico{color:var(--accent)}.lane-done .l-ico{color:var(--ok)}
.lane .count{background:none;padding:0;color:var(--faint);font-weight:500}
.l-empty{margin:0 4px;font-size:12.5px;color:var(--faint)}
.cards{gap:8px}
.card{border:1px solid color-mix(in srgb,var(--line) 70%,transparent);border-radius:14px;padding:13px 14px 12px;box-shadow:0 1px 2px rgba(0,0,0,.04);transition:box-shadow .15s,border-color .15s}
.card:hover{border-color:var(--line);box-shadow:0 2px 10px rgba(0,0,0,.06)}
.card.is-open{box-shadow:0 6px 22px rgba(0,0,0,.08);border-color:var(--line)}
.c-top{display:flex;align-items:flex-start;gap:8px}
.c-ico{width:14px;height:14px;margin-top:4px;color:var(--tone);flex:none}
.c-top h3{flex:1;min-width:0;font-size:14.5px;font-weight:620;line-height:1.5}
.c-iter{flex:none;font-size:11.5px;font-weight:600;color:var(--sub);border:1px solid var(--line);border-radius:6px;padding:0 6px;line-height:19px;margin-top:2px;font-variant-numeric:tabular-nums}
.c-iter.none{font-weight:400;color:var(--faint);border-style:dashed}
.c-desc{margin:4px 0 0 20px;font-size:13px;color:var(--sub);line-height:1.55;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.c-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:10px 0 0 20px;flex-wrap:wrap}
.pill{display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;color:var(--tone);background:var(--tone-bg);padding:2px 9px;border-radius:7px;white-space:nowrap;max-width:100%}
.pill .sep{opacity:.5;font-weight:400}.pill .t{font-weight:500;font-variant-numeric:tabular-nums}
.ico-late{font-style:normal;font-size:9px}
.ico-bang{font-style:normal;display:inline-grid;place-items:center;width:13px;height:13px;border-radius:50%;background:var(--tone);color:var(--card);font-size:9.5px;font-weight:800}
.ico-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--tone)}
.t-calm .pill{color:var(--sub)}
.c-meta{display:flex;gap:8px;align-items:center;min-width:0}
.c-meta .mk{background:none;padding:0;font-weight:500;color:var(--faint)}
.c-meta .mk.past{color:var(--danger)}.c-meta .mk.today{color:var(--warn)}.c-meta .mk.soon{color:var(--accent)}
/* 原地展开 */
.c-more{display:grid;grid-template-rows:0fr;transition:grid-template-rows .22s ease}
.card.is-open .c-more{grid-template-rows:1fr}
.c-more-in{overflow:hidden;min-height:0}
.card.is-open .c-more-in{border-top:1px solid var(--line);margin-top:12px;padding-top:12px}
.card.settled .c-more-in{overflow:visible}
.card.settled{z-index:2}
.c-shots{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin-bottom:10px}
.c-more .p0{margin:0 0 10px}
.c-more .extra{margin:0 0 8px}
.c-log{margin-bottom:10px}
.c-log p{margin:0 0 8px;font-size:12.5px;color:var(--faint)}
.c-log ul{list-style:none;margin:0;padding:0}
/* 时间线：旧的在上、最新的在下；点之间连一条竖线，最新的点是黑的 */
.c-log li{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;font-size:13px;line-height:1.45;color:var(--ink);padding:0 0 10px 18px;position:relative}
.c-log li:last-child{padding-bottom:0}
.c-log li::before{content:"";position:absolute;left:1px;top:calc(.725em - 3.5px);width:7px;height:7px;border-radius:50%;background:color-mix(in srgb,var(--faint) 70%,transparent)}
.c-log li:not(:last-child)::after{content:"";position:absolute;left:4px;top:calc(.725em + 6px);bottom:calc(-.725em + 1px);width:1.5px;border-radius:1px;background:var(--line)}
.c-log li:last-child::before{background:var(--ink)}
.c-log time{flex:none;color:var(--faint);font-variant-numeric:tabular-nums;white-space:nowrap}
.c-hint{margin:0 0 10px;font-size:12px;color:var(--sub);line-height:1.55}
.c-acts{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.c-acts.is-mine{margin:10px 0 0 20px}
/* 放不下时先缩状态（把时长挤掉），再缩次按钮；短按钮至少放得下两个字 */
.c-acts.is-mine > .pill{flex:0 6 auto;min-width:3.6em;overflow:hidden}
.c-acts.is-mine > .pill .t{overflow:hidden;text-overflow:ellipsis}
.c-acts .btn:not(.primary){min-width:min(5.2em,max-content)}
.c-foot.is-meta{margin-top:8px}
.c-foot.is-meta .c-meta{gap:12px}
.card.is-open .c-acts.is-mine{margin-top:12px}
.c-sp{flex:1}
.c-acts{flex-wrap:nowrap;min-width:0}
/* 一行放不下时：主按钮不缩，次按钮缩成「…」，悬停看全名 */
.c-acts .btn{flex:0 1 auto;min-width:0;display:inline-block;line-height:28px;overflow:hidden;text-overflow:ellipsis}
.c-acts .btn.primary{flex:none}
.c-acts .btn .ext{display:inline}
.c-top h3{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.c-more .c-detail{display:block;margin:0 0 10px}
.c-attach{display:flex;align-items:center;gap:10px;width:calc(100% - 20px);margin:10px 0 0 20px;padding:7px 10px 7px 7px;border:1px solid var(--line);border-radius:11px;
background:color-mix(in srgb,var(--panel) 45%,var(--card));color:var(--ink);text-decoration:none;text-align:left;font:inherit;cursor:pointer;transition:border-color .12s,background .12s,box-shadow .12s}
.c-attach:hover{border-color:color-mix(in srgb,var(--accent) 55%,var(--line));background:var(--card);box-shadow:0 2px 8px rgba(0,0,0,.06)}
.c-attach.is-static{cursor:default}
.at-thumb{flex:none;width:56px;height:38px;border-radius:7px;overflow:hidden;background:var(--panel);border:1px solid var(--line);display:grid;place-items:center;color:var(--faint)}
.at-thumb img{width:100%;height:100%;object-fit:cover;object-position:top left;display:block}
.at-thumb svg{width:20px;height:20px}
.at-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.at-main b{font-size:13px;font-weight:600}
.at-main span{font-size:11.5px;color:var(--sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.at-go{flex:none;width:24px;height:24px;border-radius:7px;display:grid;place-items:center;color:var(--sub);font-size:13px}
.c-attach:hover .at-go{color:var(--accent);background:var(--accent-bg)}
@media (max-width:700px){.c-attach{margin-left:0;width:100%}}
.c-link{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border:1px solid var(--line);border-radius:7px;background:var(--card);
font-size:12px;font-weight:550;color:var(--ink);text-decoration:none;white-space:nowrap;transition:border-color .12s,color .12s,background .12s}
.c-link svg{width:13px;height:13px;flex:none}
.c-link .ext{font-size:10.5px;opacity:.6}
.c-link:hover{border-color:var(--accent);color:var(--accent);background:var(--accent-bg)}
.c-foot .c-meta{flex-wrap:wrap;row-gap:4px}
.c-meta{gap:10px}
.c-detail{background:none;border:0;padding:0;font-size:12.5px;color:var(--sub);cursor:pointer}
.c-detail:hover{color:var(--ink);text-decoration:underline;text-underline-offset:3px}
.c-acts .more{margin-left:0}
.c-acts .menu{top:auto;bottom:34px}.c-acts .menu.down{top:34px;bottom:auto}
.btn{height:30px;border-radius:9px}
.btn.primary{background:var(--ink);color:var(--card);border-color:transparent}
.btn.primary:hover{filter:none;opacity:.88}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .btn.primary{color:var(--card)}}
:root[data-theme="dark"] .btn.primary{color:var(--card)}
/* 列表视图 */
#board.view-list .lanes{grid-template-columns:minmax(0,1fr)!important;gap:16px}
#board.view-list .lane.is-empty{display:none}
#board.view-list .c-desc{-webkit-line-clamp:1}
@media (max-width:700px){.shell{padding:8px 8px 12px;border-radius:14px}.c-desc,.c-foot,.c-acts.is-mine,.c-tags{margin-left:0}}
.pp-sum{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:4px}
.pp-sum div{background:var(--bg);border-radius:9px;padding:9px 11px;display:flex;flex-direction:column;gap:2px}
.pp-sum span{font-size:11.5px;color:var(--faint)}.pp-sum b{font-size:14px;color:var(--ink)}.pp-sum em{font-style:normal;font-size:11.5px;color:var(--sub);line-height:1.5}
.pp-row{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.pp-row input{font:13px inherit;font-family:inherit;color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:7px;padding:6px 8px;min-width:0}
.form .pp-check{flex-direction:row;align-items:center;gap:6px;color:var(--ink);cursor:pointer}
.pp-cap{margin:4px 0 0!important;font-size:12px!important;color:var(--faint)!important}
.later ul{gap:8px}
.later li{flex-wrap:wrap;gap:10px}
.lt-name{color:var(--ink);font-weight:550}
.lt-info{color:var(--sub);font-size:12.5px;font-variant-numeric:tabular-nums}
.lt-m{display:inline-flex;align-items:center;gap:5px;font-size:12px;padding:1px 8px;border-radius:6px;background:var(--panel);color:var(--sub)}
.lt-m.lt-done{background:var(--ok-bg);color:var(--ok)}.lt-m.lt-failed{background:var(--danger-bg);color:var(--danger)}
@media (max-width:700px){.pp-row,.pp-sum{grid-template-columns:1fr}}
.mask-btn{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--line);background:var(--card);border-radius:8px;padding:3px 9px;font-size:12.5px;color:var(--sub);cursor:pointer}
.mask-btn svg{width:14px;height:14px}
.mask-btn:hover{color:var(--ink);border-color:var(--faint)}
.mask-btn[aria-pressed="true"]{background:var(--ink);color:var(--card);border-color:transparent}
.mask-badge{display:inline-block;vertical-align:middle;margin-left:10px;font-size:12px;font-weight:600;color:var(--card);background:var(--ink);border-radius:6px;padding:1px 8px;letter-spacing:0}
.shot.ph{display:grid;place-items:center;background:repeating-linear-gradient(135deg,var(--panel) 0 10px,color-mix(in srgb,var(--panel) 60%,var(--card)) 10px 20px);cursor:default}
body[data-mask="1"] .c-acts .btn,body[data-mask="1"] .menu .item{opacity:.55}
/* ===== 控制台：左侧导航 + 顶栏 + 内容区 ===== */
.wrap,.top{display:none}
.app{display:grid;grid-template-columns:236px minmax(0,1fr);min-height:100vh}
.side{position:sticky;top:0;height:100vh;display:flex;flex-direction:column;gap:6px;padding:16px 12px;border-right:1px solid var(--line);background:color-mix(in srgb,var(--panel) 55%,var(--bg));overflow:auto}
.brand{display:flex;align-items:center;gap:10px;padding:4px 8px 14px}
.logo{display:grid;place-items:center;width:32px;height:32px;border-radius:9px;background:var(--ink);color:var(--card);flex:none}
.logo-ico{width:16px;height:16px}
.brand b{display:block;font-size:14.5px;line-height:1.2}.brand span{font-size:11.5px;color:var(--faint);letter-spacing:.02em}
.nav{display:flex;flex-direction:column;gap:2px;flex:1}
.nav-h{margin:14px 10px 4px;font-size:11.5px;font-weight:600;color:var(--faint)}
.nav-h:first-child{margin-top:0}
.nav a,.nav button{display:flex;align-items:center;gap:10px;padding:7px 10px;border-radius:8px;border:0;background:none;color:var(--sub);font-size:13.5px;text-decoration:none;cursor:pointer;text-align:left;width:100%}
.nav a:hover,.nav button:hover{background:color-mix(in srgb,var(--ink) 5%,transparent);color:var(--ink)}
.nav a[aria-current]{background:var(--card);color:var(--ink);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.06),0 0 0 1px var(--line)}
.n-ico{width:16px;height:16px;flex:none}
.nav [data-route="me"] .n-ico{color:var(--warn)}.nav [data-route="pm"] .n-ico{color:var(--calm)}.nav [data-route="ai"] .n-ico{color:var(--accent)}.nav [data-route="done"] .n-ico{color:var(--ok)}
.n-label{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.n-count{font-size:12px;color:var(--faint);font-variant-numeric:tabular-nums}
.n-count.hot{background:var(--warn);color:var(--card);font-weight:700;border-radius:9px;padding:0 7px;line-height:18px}
.n-ext .ext{opacity:.6}
.side-foot{display:flex;flex-direction:column;gap:8px;padding:12px 6px 2px;border-top:1px solid var(--line)}
.side-foot .mask-btn{justify-content:center}
.side-foot .theme{justify-content:space-between}
.side-link{font-size:12px;color:var(--faint);text-decoration:none;text-align:center}.side-link:hover{color:var(--ink)}
.main{min-width:0;padding:0 28px 40px}
.topbar{position:sticky;top:0;z-index:4;display:flex;justify-content:space-between;align-items:center;gap:20px;padding:16px 0 14px;margin-bottom:16px;
background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);transition:box-shadow .15s}
/* 顶栏平时不画分割线，滚动后内容从下面经过时才加一道淡阴影 */
.topbar.scrolled{box-shadow:0 1px 0 var(--line),0 6px 16px -10px rgba(0,0,0,.18)}
.tb-title h1{font-size:19px;margin:0 0 3px;display:flex;align-items:center}
.tb-title .sum{font-size:13px}.tb-title .sum b{font-size:14px}.tb-title .chase{margin-top:2px;font-size:12.5px}
.tb-tools{display:flex;align-items:center;gap:14px;flex:none}
.search{display:flex;align-items:center;gap:7px;height:34px;padding:0 11px;border:1px solid var(--line);border-radius:9px;background:var(--card);color:var(--faint);width:240px}
.search:focus-within{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 15%,transparent)}
.search svg{width:15px;height:15px;flex:none}
.search input{border:0;outline:0;background:none;font:inherit;font-size:13px;color:var(--ink);width:100%}
.search input::placeholder{color:var(--faint)}
.updated{font-size:12px;white-space:nowrap}
.icon-btn{width:30px;height:30px;display:grid;place-items:center;border:0;background:none;border-radius:8px;color:var(--sub);cursor:pointer;flex:none}
.icon-btn:hover{background:var(--panel);color:var(--ink, inherit)}
.icon-btn svg{width:16px;height:16px}
.icon-btn.is-spin{color:var(--accent, var(--sub));cursor:default}
.icon-btn.is-spin svg{animation:sync-spin 1s linear infinite}
@keyframes sync-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.icon-btn.is-spin svg{animation-duration:3s}}
.q-hide{display:none!important}
/* 视图切换 */
.sched-view,.side-view{display:none}
#parked{display:none}
.main[data-route="schedule"] .shell{display:none}
.main[data-route="schedule"] .sched-view{display:block}
.main[data-route="projects"] #board,.main[data-route="later"] #board,.main[data-route="parked"] #board,.main[data-route="handed"] #board,.main[data-route="ds"] #board,.main[data-route="stats"] #board{display:none}
.main[data-route="projects"] #parked,.main[data-route="later"] #parked,.main[data-route="parked"] #parked,.main[data-route="handed"] #parked,.main[data-route="ds"] #parked,.main[data-route="stats"] #parked{display:block}
.main[data-route="projects"] .projects-view,.main[data-route="later"] .later-view,.main[data-route="parked"] .parked-view,.main[data-route="handed"] .handed-view,.main[data-route="ds"] .ds-view,.main[data-route="stats"] .stats-view{display:block}
.st-scope{margin:0 0 14px;color:var(--sub);font-size:13px}
.st-h[data-tip]{cursor:help}.st-range{margin-left:8px;font-size:12px;font-weight:400;color:var(--faint)}
.stats-view .st-h:not(.st-h-big){margin-bottom:12px}.stats-view .st-h-big + .st-grid,.stats-view .st-h-top + .st-grid{margin-top:12px}
.st-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px}
.st-tile{display:flex;flex-direction:column;gap:6px;padding:16px;background:var(--card);border:1px solid var(--line);border-radius:14px;cursor:help}
.st-label{font-size:13px;color:var(--sub)}
.st-value{font-size:30px;font-weight:600;line-height:1.1;color:var(--ink);letter-spacing:-.01em}
.st-sub{font-size:12.5px;color:var(--faint);line-height:1.5}
.st-flag{display:inline-block;margin-right:6px;padding:0 6px;border-radius:6px;font-size:11.5px;font-weight:600;color:var(--warn);background:color-mix(in srgb,var(--warn) 14%,transparent)}
.st-tile{position:relative;overflow:hidden}
.st-tile::before{content:"";position:absolute;left:0;top:0;right:0;height:3px;background:var(--st,transparent)}
.st-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.st-pill{display:inline-flex;align-items:center;gap:3px;flex:none;padding:1px 7px 1px 5px;border-radius:999px;font-size:11.5px;font-weight:600;color:var(--st-ink,var(--faint));background:var(--st-bg,color-mix(in srgb,var(--ink) 6%,transparent))}
.st-pill svg{width:12px;height:12px}
.st-good{--st:var(--ok);--st-ink:var(--ok);--st-bg:var(--ok-bg)}
.st-watch{--st:var(--warn);--st-ink:var(--warn);--st-bg:var(--warn-bg);border-color:color-mix(in srgb,var(--warn) 40%,var(--line))}
.st-bad{--st:var(--danger);--st-ink:var(--danger);--st-bg:var(--danger-bg);border-color:color-mix(in srgb,var(--danger) 45%,var(--line))}
.st-none .st-pill{font-weight:500}
.st-h{margin:24px 0 10px;font-size:14px;font-weight:600;color:var(--ink)}
.st-week{display:flex;flex-wrap:wrap;gap:10px;list-style:none;margin:0;padding:0}
.st-week li{display:flex;align-items:baseline;gap:6px;padding:10px 14px;background:var(--card);border:1px solid var(--line);border-radius:12px}
.st-week b{font-size:20px;font-weight:600;color:var(--ink)}.st-week span{font-size:13px;color:var(--sub)}
.st-how{margin:18px 0 0;color:var(--faint);font-size:12.5px}
.tl{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
.tl li{display:grid;grid-template-columns:88px 64px 1fr;gap:2px 10px;font-size:12.5px;color:var(--sub);line-height:1.5}
.tl li.tl-d .tl-what{color:var(--ink);font-weight:500}
.tl-at{color:var(--faint);font-variant-numeric:tabular-nums}.tl-who{color:var(--sub)}
.tl-src{grid-column:3;font-size:11.5px;color:var(--faint)}
.st-h-big{margin-top:40px;padding-top:24px;border-top:1px solid var(--line);font-size:16px}
.cr-weeks{margin-top:14px}
.st-h-top{margin-top:0;font-size:16px}
.dg-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.dg-row{display:grid;grid-template-columns:minmax(0,1fr) 140px 120px 110px;align-items:center;gap:16px;padding:14px 16px;background:var(--card);border:1px solid var(--line);border-radius:12px;cursor:help}
.dg-main{display:flex;flex-direction:column;gap:3px;min-width:0}
.dg-label{font-size:14px;color:var(--ink)}.dg-hint{font-size:12.5px;color:var(--faint)}
.dg-bar{height:6px;border-radius:3px;background:color-mix(in srgb,var(--ink) 8%,transparent);overflow:hidden}
.dg-bar i{display:block;height:100%;background:var(--sub);border-radius:3px}
.dg-num{display:flex;flex-direction:column;font-size:20px;font-weight:600;color:var(--ink);line-height:1.2}.dg-num small{font-size:12px;font-weight:400;color:var(--faint)}
.dg-st{justify-self:end;font-size:12px;font-weight:600;padding:2px 8px;border-radius:6px;color:var(--sub);background:color-mix(in srgb,var(--ink) 6%,transparent)}
.dg-ready .dg-st{color:var(--ok,#1a7f4b);background:color-mix(in srgb,var(--ok,#1a7f4b) 14%,transparent)}.dg-ready .dg-bar i{background:var(--ok,#1a7f4b)}
.dg-far .dg-st{color:var(--warn);background:color-mix(in srgb,var(--warn) 14%,transparent)}
@media (max-width:720px){.dg-row{grid-template-columns:1fr auto}.dg-bar{grid-column:1/-1;order:3}}
.cr-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.cr-list li{display:flex;align-items:center;gap:12px;padding:12px 14px;background:var(--card);border:1px solid var(--line);border-radius:12px}
.cr-list li.cr-dismissed,.cr-list li.cr-exam{opacity:.62}
.cr-main{flex:1;min-width:0;display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px}
.cr-kind{font-size:12px;font-weight:600;color:var(--ink);padding:1px 7px;border-radius:6px;background:color-mix(in srgb,var(--ink) 7%,transparent)}
.cr-name{font-size:13.5px;color:var(--ink)}.cr-when{font-size:12px;color:var(--faint)}
.cr-detail{flex-basis:100%;margin:2px 0 0;font-size:12.5px;color:var(--sub);line-height:1.55}
.cr-st{font-size:12px;color:var(--faint);white-space:nowrap}
.cr-acts{display:flex;gap:6px;flex:none}
@media (max-width:720px){.cr-list li{flex-wrap:wrap}.cr-acts{width:100%}}
.main[data-route="all"]:is([data-lane="me"],[data-lane="pm"],[data-lane="ai"],[data-lane="done"]) .lanes{grid-template-columns:minmax(0,1fr)!important}
.main[data-route="all"]:is([data-lane="me"],[data-lane="pm"],[data-lane="ai"],[data-lane="done"]) .lane h2{display:none}
.main[data-route="all"]:is([data-lane="me"],[data-lane="pm"],[data-lane="ai"],[data-lane="done"]) .cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(340px,100%),1fr));align-items:start}
.main[data-route="all"][data-lane="me"] .lane:not(.lane-me),.main[data-route="all"][data-lane="pm"] .lane:not(.lane-pm),.main[data-route="all"][data-lane="ai"] .lane:not(.lane-ai),.main[data-route="all"][data-lane="done"] .lane:not(.lane-done){display:none}
.main[data-route="all"]:is([data-lane="me"],[data-lane="pm"],[data-lane="ai"],[data-lane="done"]) .lane.is-empty{display:block}
.main[data-route="all"]:is([data-lane="me"],[data-lane="pm"],[data-lane="ai"],[data-lane="done"]) .l-empty{padding:40px 0;text-align:center;font-size:13.5px}
/* 请假 */
.gt-leave{position:absolute;top:0;bottom:0;width:var(--w);background:repeating-linear-gradient(135deg,color-mix(in srgb,var(--warn) 16%,transparent) 0 4px,transparent 4px 8px);pointer-events:auto}
.gt-day.lv{color:var(--warn);font-weight:600}
.sum-leave{display:inline-block;margin-left:12px;font-size:12px;font-weight:600;color:var(--warn);background:var(--warn-bg);border-radius:6px;padding:1px 8px;cursor:help}
.lv-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
.lv-list li{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:9px;background:var(--bg)}
.lv-list li b{font-size:13.5px;font-variant-numeric:tabular-nums}.lv-list li span{flex:1;font-size:12.5px;color:var(--sub)}
.lv-list li.past{opacity:.6}
.lv-add{margin-top:4px}
/* 工作台筛选 */
.shell-head{flex-wrap:wrap;gap:10px}
.flt{display:inline-flex;flex-wrap:wrap;gap:2px;background:color-mix(in srgb,var(--ink) 6%,transparent);border-radius:10px;padding:3px}
.flt button{display:inline-flex;align-items:center;gap:6px;border:0;background:none;padding:5px 11px;border-radius:8px;font-size:12.5px;color:var(--sub);cursor:pointer;white-space:nowrap}
.flt button:hover{color:var(--ink)}
.flt button[aria-pressed="true"]{background:var(--card);color:var(--ink);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.flt button[aria-pressed="true"] b{color:var(--sub)}
.flt b{font-weight:500;color:var(--faint);font-variant-numeric:tabular-nums}
.f-ico{width:14px;height:14px}
.flt-r{display:flex;align-items:center;gap:10px;margin-left:auto}
.iter-hide{display:none!important}
.main[data-route="all"]:is([data-lane="me"],[data-lane="pm"],[data-lane="ai"],[data-lane="done"]) .seg{display:none}
/* 表格 */
.tbl-wrap{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:auto}
.tbl{width:100%;border-collapse:collapse;font-size:13px}
.tbl th{position:sticky;top:0;text-align:left;font-weight:600;font-size:12px;color:var(--faint);padding:10px 14px;background:var(--card);border-bottom:1px solid var(--line);white-space:nowrap}
.tbl td{padding:10px 14px;border-bottom:1px solid color-mix(in srgb,var(--line) 70%,transparent);vertical-align:middle}
.tbl tr:last-child td{border-bottom:0}
.tbl .grp td{background:color-mix(in srgb,var(--panel) 60%,var(--card));padding:8px 14px}
.tbl .grp b{font-size:13px;margin-right:10px}.tbl .grp span{font-size:12px;color:var(--faint)}
.tbl .row[data-detail]{cursor:pointer}
.tbl .row[data-detail]:hover td{background:color-mix(in srgb,var(--ink) 3%,transparent)}
.tbl{table-layout:auto}
.r-name{font-weight:550;width:46%;min-width:200px}
.r-name div{display:flex;align-items:flex-start;gap:8px}
.r-name .c-ico{margin-top:2px}
.r-dim{color:var(--sub);white-space:nowrap}
.r-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--sub)}
.r-mk .mk{white-space:nowrap}
/* 迭代排期：甘特图 / 表格 */
.sv-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px}
.sched-view[data-sv="gantt"] .tbl-wrap,.sched-view[data-sv="table"] .gt,.sched-view[data-sv="table"] .gt-legend{display:none}
.gt-legend{display:flex;gap:14px;flex-wrap:wrap;margin:0;font-size:12px;color:var(--sub)}
.gt-legend span{display:inline-flex;align-items:center;gap:6px}
.lg-bar{display:inline-block;width:18px;height:8px;border-radius:4px;background:var(--accent-bg);border:1px solid color-mix(in srgb,var(--accent) 50%,transparent)}
.lg-later{background:repeating-linear-gradient(135deg,var(--panel) 0 3px,var(--line) 3px 6px);border-color:var(--faint)}
.lg-mk{display:inline-block;width:8px;height:8px;transform:rotate(45deg);background:var(--accent)}
.lg-s{display:inline-block;width:2px;height:12px;background:var(--ink)}
.lg-today{display:inline-block;width:2px;height:12px;background:var(--danger)}
.lg-iter{display:inline-block;width:0;height:12px;border-left:2px dashed var(--faint)}
.gt{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden}
.gt-scroll{overflow-x:auto;overscroll-behavior-x:contain}
.gt-grid{--lab:300px;width:calc(var(--lab) + var(--n) * var(--w));min-width:100%}
.gt-headrow,.gt-row,.gt-grp{display:grid;grid-template-columns:var(--lab) calc(var(--n) * var(--w))}
.gt-lab{position:sticky;left:0;z-index:3;background:var(--card);display:flex;align-items:center;gap:8px;padding:0 12px;min-width:0;border-right:1px solid var(--line)}
.gt-corner{font-size:12px;font-weight:600;color:var(--faint)}
.gt-days{display:flex;height:48px;align-items:flex-end;border-bottom:1px solid var(--line)}
.gt-day{position:relative;flex:none;width:var(--w);text-align:center;font-size:11px;color:var(--faint);padding-bottom:6px;font-variant-numeric:tabular-nums}
.gt-day.wk{color:color-mix(in srgb,var(--faint) 60%,transparent)}
.gt-day.now{color:var(--danger);font-weight:700}
.gt-day em{position:absolute;left:3px;top:-22px;font-style:normal;font-size:11.5px;font-weight:600;color:var(--sub);white-space:nowrap}
.gt-headrow{border-bottom:1px solid var(--line)}.gt-headrow .gt-lab{height:48px;border-bottom:1px solid var(--line)}
.gt-body{position:relative}
.gt-overlay{position:absolute;top:0;bottom:0;left:var(--lab);width:calc(var(--n) * var(--w));pointer-events:none;z-index:0}
.gt-wk{position:absolute;top:0;bottom:0;width:var(--w);background:color-mix(in srgb,var(--panel) 55%,transparent)}
.gt-today{position:absolute;top:0;bottom:0;width:0;border-left:2px solid var(--danger);z-index:1}
.gt-today b{position:absolute;top:2px;left:3px;font-size:10.5px;color:var(--danger);font-weight:700;white-space:nowrap}
.gt-iter{position:absolute;top:0;bottom:0;width:0;border-left:1.5px dashed color-mix(in srgb,var(--faint) 80%,transparent);pointer-events:auto}
.gt-iter b{position:absolute;bottom:4px;left:3px;font-size:10.5px;font-weight:600;color:var(--sub);background:var(--card);padding:0 3px;border-radius:3px;white-space:nowrap}
.gt-grp{position:relative;z-index:1}
.gt-grp .gt-lab{height:34px;background:color-mix(in srgb,var(--panel) 60%,var(--card));gap:10px}
.gt-grp .gt-lab b{font-size:13px}.gt-grp .gt-lab span{font-size:12px;color:var(--faint)}
.gt-grp .gt-track{background:color-mix(in srgb,var(--panel) 35%,transparent)}
.gt-row{position:relative;z-index:1;border-top:1px solid color-mix(in srgb,var(--line) 60%,transparent)}
.gt-row .gt-lab{height:44px}
.gt-row[data-detail]{cursor:pointer}
.gt-row[data-detail]:hover .gt-lab,.gt-row[data-detail]:hover .gt-track{background-color:color-mix(in srgb,var(--ink) 3%,transparent)}
.gt-row[data-detail]:hover .gt-lab{background:color-mix(in srgb,var(--ink) 3%,var(--card))}
.gt-name{flex:1;min-width:0;font-size:13px;font-weight:550;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.gt-st{flex:none;font-size:11.5px;font-weight:600;color:var(--tone,var(--sub));background:var(--tone-bg,var(--panel));border-radius:6px;padding:1px 7px;max-width:110px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.gt-track{position:relative;height:100%}
.gt-bar{position:absolute;top:50%;height:14px;margin-top:-7px;border-radius:7px;background:var(--tone-bg);border:1px solid color-mix(in srgb,var(--tone) 55%,transparent);pointer-events:auto}
.gt-bar.k-later{background:repeating-linear-gradient(135deg,var(--panel) 0 4px,var(--line) 4px 8px);border-color:var(--faint);border-style:dashed}
.gt-bar.k-my{border-width:2px}
.gt-bar.late{background:var(--danger-bg);border-color:color-mix(in srgb,var(--danger) 60%,transparent)}
.gt-over{position:absolute;top:50%;height:14px;margin-top:-7px;border-radius:0 7px 7px 0;background:repeating-linear-gradient(135deg,color-mix(in srgb,var(--danger) 22%,transparent) 0 4px,transparent 4px 8px);border:1px dashed color-mix(in srgb,var(--danger) 55%,transparent);border-left:0;pointer-events:auto}
.gt-bar.late{border-radius:7px 0 0 7px}
.gt-mk{position:absolute;top:50%;width:9px;height:9px;margin:-4.5px 0 0 -4.5px;transform:rotate(45deg);background:var(--faint);border:1.5px solid var(--card);pointer-events:auto;z-index:2}
.gt-mk.past{background:var(--danger)}.gt-mk.today{background:var(--warn)}.gt-mk.soon{background:var(--accent)}
.gt-s{position:absolute;top:50%;width:2px;height:22px;margin:-11px 0 0 -1px;background:var(--ink);border-radius:1px;pointer-events:auto;z-index:2}
@media (max-width:900px){.gt-grid{--lab:170px}.gt-st{display:none}}
/* 建议排期 */
.sug{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:0 0 6px;margin-bottom:14px}
.sug summary{list-style:none;display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:14px 16px 10px;cursor:pointer}
.sug summary::-webkit-details-marker{display:none}
.sug-t{font-size:14.5px;font-weight:650}
.sug-sum{flex:1;font-size:13px;color:var(--sub)}.sug-sum b{color:var(--ink)}.sug-sum .sug-bad{color:var(--danger)}
.sug-how{margin:0 16px 8px;font-size:12px;color:var(--faint);line-height:1.6}
.sg-list{list-style:none;margin:0;padding:0}
.sg{display:grid;grid-template-columns:26px minmax(0,2.2fr) 120px 110px 84px minmax(0,2fr) auto;gap:12px;align-items:center;padding:9px 16px;border-top:1px solid color-mix(in srgb,var(--line) 70%,transparent);font-size:13px;cursor:pointer}
.sg:hover{background:color-mix(in srgb,var(--ink) 3%,transparent)}
.sg-n{width:22px;height:22px;border-radius:50%;display:grid;place-items:center;background:var(--panel);font-size:11.5px;font-weight:700;color:var(--sub)}
.sg-name{display:flex;align-items:center;gap:7px;min-width:0;font-weight:550}.sg-name span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sg-name .c-ico{margin-top:0}
.sg-when{font-variant-numeric:tabular-nums;white-space:nowrap}.sg-when em{font-style:normal;color:var(--faint);margin-left:6px;font-size:12px}
.sg-dl{color:var(--sub);font-size:12.5px;white-space:nowrap;font-variant-numeric:tabular-nums}
.sg-fit{font-size:12px;font-weight:600;border-radius:6px;padding:1px 8px;justify-self:start;white-space:nowrap}
.f-ok .sg-fit{color:var(--ok);background:var(--ok-bg)}.f-tight .sg-fit{color:var(--warn);background:var(--warn-bg)}
.f-late .sg-fit,.f-overdue .sg-fit{color:var(--danger);background:var(--danger-bg)}.f-free .sg-fit{color:var(--sub);background:var(--panel)}
.sg-adv{font-size:12.5px;color:var(--sub);min-width:0}
.sg-act{justify-self:end}.sg-act .btn{height:28px;font-size:12.5px}
.gt-ghost{position:absolute;top:50%;height:22px;margin-top:-11px;border-radius:8px;border:1.5px dashed var(--ink);opacity:.45;pointer-events:auto;z-index:1}
.gt-ghost.f-late,.gt-ghost.f-overdue{border-color:var(--danger);opacity:.7}
.gt-ghost.is-set{border-style:solid;border-width:2px;opacity:.8}
.c-sched{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--sub);white-space:nowrap;font-variant-numeric:tabular-nums;cursor:help}
.c-sched.m-failed{color:var(--danger)}
.ss-row{grid-template-columns:repeat(2,minmax(0,1fr))}
.ss-warn{display:block;margin-top:4px;font-weight:500;line-height:1.55}
.c-sched.is-clash{color:var(--danger);font-weight:600}
.rv-nudge{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px;padding:7px 8px 7px 12px;border-radius:10px;background:var(--warn-bg);border:1px solid color-mix(in srgb,var(--warn) 30%,transparent)}
.rv-t{font-size:13px;font-weight:650;color:var(--warn)}
.rv-r{flex:1 1 10em;min-width:10em;font-size:12.5px;color:var(--ink);white-space:pre-line;cursor:help}
.rv-nudge .btn{height:26px;font-size:12px;padding:0 10px}
.sum-clash{display:inline-block;margin-left:10px;font-size:12px;font-weight:600;color:var(--danger);background:var(--danger-bg);border-radius:6px;padding:1px 8px;text-decoration:none;white-space:pre-line}
.sum-clash:hover{filter:brightness(.97)}
.gt-loadrow{display:grid;grid-template-columns:var(--lab) calc(var(--n) * var(--w));border-bottom:1px solid var(--line);position:relative;z-index:1}
.gt-loadrow .gt-lab{height:26px;font-size:11.5px;color:var(--faint);gap:6px}
.gt-loadrow .gt-lab em{font-style:normal;width:15px;height:15px;border-radius:50%;border:1px solid var(--line);display:grid;place-items:center;font-size:10px;cursor:help}
.gt-load{display:flex;align-items:center;height:26px}
.ld{flex:none;width:var(--w);height:16px;display:grid;place-items:center;font-size:10.5px;font-weight:700;font-variant-numeric:tabular-nums;border-radius:4px;cursor:default}
.ld.one{background:color-mix(in srgb,var(--accent) 14%,transparent);color:var(--accent)}
.ld.hot{background:var(--danger);color:#fff;cursor:help}
.gt-clash{position:absolute;top:50%;height:24px;margin-top:-12px;width:var(--w);background:repeating-linear-gradient(135deg,color-mix(in srgb,var(--danger) 45%,transparent) 0 3px,transparent 3px 6px);border-top:2px solid var(--danger);border-bottom:2px solid var(--danger);z-index:2;pointer-events:auto}
.ss-calc{margin:0!important;font-size:12.5px!important;color:var(--sub)!important}.ss-calc.bad{color:var(--danger)!important}
.lg-ghost{display:inline-block;width:18px;height:10px;border-radius:4px;border:1.5px dashed var(--ink);opacity:.5}
@media (max-width:1100px){.sg{grid-template-columns:26px minmax(0,1fr) auto;row-gap:4px}.sg-when,.sg-dl,.sg-fit,.sg-adv{grid-column:2}.sg-act{grid-column:3;grid-row:1}}
/* 已往后排 / 不需要设计 */
.sv-h{display:none}.sv-h span{font-size:13px;color:var(--faint);font-weight:500}
.sv-list{list-style:none;margin:0;padding:0;background:var(--card);border:1px solid var(--line);border-radius:14px}
.sv-list li{display:flex;align-items:center;flex-wrap:wrap;gap:10px;padding:12px 16px;border-bottom:1px solid color-mix(in srgb,var(--line) 70%,transparent)}
.sv-list li:last-child{border-bottom:0}
.sv-list li.ds-bf{padding:8px 16px 8px 32px;background:color-mix(in srgb,var(--ink) 2%,transparent)}
.sv-list li[data-detail]{cursor:pointer}.sv-list li[data-detail]:hover{background:color-mix(in srgb,var(--ink) 3%,transparent)}
.pj{margin:0 0 18px}
.pj-top{display:flex;justify-content:flex-end;margin:0 0 8px;font-size:12px;color:var(--faint)}
.pj-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px 12px;padding:0 4px 8px}
.pj-name{font-size:14.5px;font-weight:600;color:var(--ink)}
.pj-st{font-size:11.5px;font-weight:600;padding:1px 8px;border-radius:6px}
.pj-st.pj-none{background:var(--mute-bg);color:var(--mute)}.pj-st.pj-good{background:var(--ok-bg);color:var(--ok)}.pj-st.pj-watch{background:var(--warn-bg);color:var(--warn)}.pj-st.pj-bad{background:var(--danger-bg);color:var(--danger)}
.pj-live.soon,.pj-live.today{color:var(--warn);font-weight:600}.pj-live.past{color:var(--faint)}
.pj-end.pj-watch{color:var(--warn)}.pj-end.pj-bad{color:var(--danger);font-weight:600}
.pj-role{font-size:11.5px;font-weight:600;padding:1px 8px;border-radius:6px;background:var(--accent-bg);color:var(--accent)}
.pj-turn{font-size:12px;font-weight:600;color:var(--warn)}
.pj-ended{margin-top:8px}.pj-ended summary{cursor:pointer;list-style:none}.pj-ended summary::-webkit-details-marker{display:none}
.pj-link{font-size:12.5px;color:var(--sub);text-decoration:none}.pj-link:hover{color:var(--ink)}
.d-proj{color:var(--ink)}
.sv-empty{padding:40px 16px;text-align:center;color:var(--faint);font-size:13.5px;background:var(--card);border:1px dashed var(--line);border-radius:14px;margin:0}
.foot{margin-top:24px}
@media (max-width:900px){
  .app{grid-template-columns:minmax(0,1fr)}
  .side{position:sticky;top:0;z-index:5;height:auto;flex-direction:row;align-items:center;gap:8px;padding:8px 12px;border-right:0;border-bottom:1px solid var(--line);overflow-x:auto}
  .brand{padding:0 6px 0 0}.brand div{display:none}
  .nav{flex-direction:row;gap:4px;flex:none}
  .nav-h,.n-ext{display:none}
  .nav a,.nav button{width:auto;white-space:nowrap;padding:6px 10px}
  .side-foot{flex-direction:row;border-top:0;padding:0;flex:none}
  .side-foot .theme,.side-link{display:none}
  .main{padding:0 14px 32px}
  .topbar{position:static;flex-direction:column;align-items:stretch;gap:10px}
  .search{width:auto}
}
/* 需求类型（页面分流） */
.c-tags{display:flex;flex-wrap:wrap;gap:5px;align-items:center;margin:6px 0 0 22px}
.c-tags .c-iter{margin-top:0}
.c-node{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--sub);border:1px solid var(--line);border-radius:6px;padding:0 6px;line-height:19px;white-space:nowrap;cursor:help}
.c-node svg{width:12px;height:12px;opacity:.7}
.c-node em{font-style:normal;color:var(--faint);margin-left:1px}
.c-far em{color:var(--warn);margin-left:4px}
.c-node.is-design{color:var(--ink)}
.c-tri{flex:none;font-size:11.5px;font-weight:600;border-radius:6px;padding:0 6px;line-height:19px;white-space:nowrap;cursor:help}
.tri-deep{color:var(--danger);background:var(--danger-bg)}
.tri-down{color:var(--warn);background:var(--warn-bg)}
.tri-light{color:var(--accent);background:var(--accent-bg)}
.tri-none{color:var(--sub);background:var(--panel)}
.tri-none-yet{color:var(--faint);background:none;border:1px dashed var(--line);font-weight:500}
.tri-deep-t{color:var(--danger)}.tri-down-t{color:var(--warn)}.tri-light-t{color:var(--accent)}.tri-none-t{color:var(--sub)}
.d-tri{list-style:none;margin:6px 0 0;padding:0;display:flex;flex-direction:column;gap:6px}
.d-tri li{display:grid;grid-template-columns:110px minmax(0,1fr);gap:10px;align-items:baseline;padding:8px 10px;border-radius:9px;background:var(--tone-bg,var(--panel))}
.d-tri li.tri-deep{--tone-bg:var(--danger-bg)}.d-tri li.tri-down{--tone-bg:var(--warn-bg)}.d-tri li.tri-light{--tone-bg:var(--accent-bg)}.d-tri li.tri-none{--tone-bg:var(--panel)}
.d-tri-k{font-size:13px;font-weight:600;display:flex;gap:6px;align-items:baseline}.d-tri-k b{font-weight:500;font-size:12px;opacity:.8}
.d-tri-p{font-size:12.5px;color:var(--sub);line-height:1.55}
#tip{position:fixed;z-index:60;max-width:280px;background:var(--ink);color:var(--bg);font-size:12px;line-height:1.55;padding:7px 10px;border-radius:8px;
pointer-events:none;opacity:0;transform:translateY(-2px);transition:opacity .12s,transform .12s;box-shadow:0 6px 18px rgba(0,0,0,.18)}
#tip.show{opacity:1;transform:none}
.btn[aria-disabled="true"]{border-color:transparent;background:var(--panel);color:var(--sub);font-weight:500;cursor:default}
.btn[aria-disabled="true"]::before{content:"";width:6px;height:6px;border-radius:50%;margin-right:4px;background:var(--tone,var(--accent));opacity:.7}.item[aria-disabled="true"]{color:var(--faint);cursor:default}
#toast{position:fixed;left:50%;bottom:24px;transform:translate(-50%,20px);opacity:0;pointer-events:none;background:var(--ink);color:var(--bg);
padding:9px 16px;border-radius:10px;font-size:13px;transition:opacity .2s,transform .2s;max-width:calc(100vw - 32px)}
#toast.show{opacity:1;transform:translate(-50%,0)}#toast.bad{background:var(--danger);color:#fff}
@media (max-width:1180px){.lanes{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:700px){.wrap{padding:20px 16px 40px}.lanes{grid-template-columns:minmax(0,1fr)}.cards{grid-template-columns:minmax(0,1fr)}.sum .dot{margin:0 6px}.top{align-items:flex-start}}
`;

// ---- 服务 ----
const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
/** 只认本机地址打开的页面；能挡住别的网站借你的浏览器来点按钮 */
function trusted(req: IncomingMessage, write: boolean): boolean {
  const okHosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
  if (!okHosts.includes(req.headers.host ?? "")) return false;
  if (!write) return true;
  const origin = req.headers.origin;
  if (origin && !okHosts.map((h) => `http://${h}`).includes(origin)) return false;
  return req.headers["x-board"] === "1";
}
const json = (res: ServerResponse, code: number, data: unknown) =>
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(data));
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let b = "";
    req.on("data", (c) => {
      b += c;
      if (b.length > 50_000) reject(new Error("内容太长"));
    });
    req.on("end", () => resolve(b));
    req.on("error", reject);
  });
}

export function startBoard(actions: BoardActions) {
  createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const write = req.method === "POST";
    if (!trusted(req, write)) return json(res, 403, { ok: false, msg: "只能从本机打开" });
    try {
      if (url.pathname === "/" && req.method === "GET") {
        return res
          .writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
          .end(boardHtml(url.searchParams.get("test") === "1", /(?:^|;\s*)board_mask=1(?:;|$)/.test(req.headers.cookie ?? "")));
      }
      if (url.pathname === "/go") {
        const c = url.searchParams.get("c") ?? "";
        const t = url.searchParams.get("t") ?? "";
        if (!/^[\w-]+$/.test(c) || !/^[\w.-]+$/.test(t)) return res.writeHead(400).end("链接不对");
        const link = await actions.permalink({ channel: c, ts: t });
        if (!link) return res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end(CHAT_NAME + " 里找不到这条消息");
        return res.writeHead(302, { location: link }).end();
      }
      if (url.pathname === "/shot") {
        const d = loadState().drafts?.[url.searchParams.get("j") ?? ""];
        const p = d?.result?.screenshots?.[Number(url.searchParams.get("i"))];
        const type = p ? MIME[extname(p).toLowerCase()] : undefined;
        if (!p || !type || !existsSync(p)) return res.writeHead(404).end();
        return res.writeHead(200, { "content-type": type, "cache-control": "max-age=300" }).end(readFileSync(p));
      }
      if (url.pathname === "/api/leaves") {
        const st = loadState();
        const t = todayYmd();
        const list = (st.leaves ?? []).filter((l) => l.end >= shiftDay(t, -30)).map((l) => {
          let n = 0;
          for (let d = l.start; d <= l.end; d = shiftDay(d, 1)) if (!isWeekend(d)) n++;
          return { ...l, days: n, past: l.end < t };
        });
        return json(res, 200, { ok: true, leaves: list, today: t });
      }
      if (url.pathname === "/api/people") {
        const q = (url.searchParams.get("q") ?? "").slice(0, 40);
        if (MASK) return json(res, 200, { ok: true, people: q ? [{ name: "测试设计师 A", email: "designer-a@example.com", title: "UX 设计" }, { name: "测试设计师 B", email: "designer-b@example.com", title: "UI 设计" }] : [] });
        return json(res, 200, { ok: true, people: await actions.searchPeople(q) });
      }
      if (url.pathname === "/api/review-share-plan") {
        const p = reviewSharePlan(url.searchParams.get("job") ?? "");
        if (MASK) return json(res, 200, { ok: true, ...p, name: "测试需求", text: "Hi，「测试需求」的设计稿出好了，想约个时间一起过一下：\n• 分享页：https://example.com/share", to: p.to.map(() => ({ name: "测试产品", email: "pm@example.com", title: "产品" })) });
        return json(res, 200, { ok: true, ...p });
      }
      if (url.pathname === "/api/pass-plan") {
        const d = loadState().drafts?.[url.searchParams.get("job") ?? ""];
        if (!d) throw new Error("找不到这份稿子");
        const wid = d.job.work_item_id;
        const it = (readShadow()?.items[wid] ?? {}) as Record<string, any>;
        return json(res, 200, { ok: true, name: MASK ? "测试需求" : d.job.req_name, meegleOk: /^\d+$/.test(wid) || /^\d+$/.test(String(it.meegle_id ?? "")) });
      }
      if (url.pathname === "/api/sync-status") return json(res, 200, { ok: true, ...syncStatus(), tip: syncTip() });
      if (url.pathname === "/api/handoff-plan") {
        return json(res, 200, { ok: true, ...handoffPlan(url.searchParams.get("wid") ?? "") });
      }
      if (url.pathname === "/api/sched-plan") {
        return json(res, 200, { ok: true, ...schedPlan(url.searchParams.get("wid") ?? "") });
      }
      if (url.pathname === "/api/postpone-plan") {
        return json(res, 200, { ok: true, ...postponePlan(url.searchParams.get("wid") ?? "", { start: url.searchParams.get("start") ?? undefined, end: url.searchParams.get("end") ?? undefined }) });
      }
      if (url.pathname === "/api/draft-plan") {
        return json(res, 200, { ok: true, ...(await actions.draftPlan(url.searchParams.get("wid") ?? "")) });
      }
      if (url.pathname === "/api/sendpm") {
        return json(res, 200, { ok: true, ...(await actions.sendPmPreview(url.searchParams.get("wid") ?? "")) });
      }
      if (url.pathname === "/api/resend") {
        return json(res, 200, { ok: true, ...(await actions.resendPreview(url.searchParams.get("wid") ?? "")) });
      }
      if (url.pathname === "/api/answer") {
        if (!actions.answerTemplate) return json(res, 404, { ok: false, msg: "没有这个功能" });
        return json(res, 200, { ok: true, ...(await actions.answerTemplate(url.searchParams.get("wid") ?? "")) });
      }
      if (url.pathname === "/api/nudge") {
        return json(res, 200, { ok: true, ...(await actions.nudgePreview(url.searchParams.get("wid") ?? "")) });
      }
      if (url.pathname === "/api/act" && write) {
        const body = JSON.parse((await readBody(req)) || "{}") as { act?: string; arg?: string; text?: string };
        if (!body.act || !body.arg) return json(res, 400, { ok: false, msg: "缺参数" });
        const msg = await actions.run(body.act, body.arg, body.text);
        return json(res, 200, { ok: true, msg });
      }
      res.writeHead(404).end();
    } catch (err) {
      console.error("[board]", err);
      const msg = (err as Error)?.message ?? String(err);
      if (url.pathname.startsWith("/api/")) return json(res, 500, { ok: false, msg });
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end(`看板出错：${msg}`);
    }
  })
    .on("error", (err) => console.error("[board] 启动失败", err))
    .listen(PORT, "127.0.0.1", () => console.log(`[board] http://localhost:${PORT}`));
}
