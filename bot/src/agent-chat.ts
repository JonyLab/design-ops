// Tog 的「代理」对话：研发、产品私信 Tog 提问，交给设计 agent（design-agent.ts）作答。
// - 自己答 / 先问清楚：直接在对话里回。
// - 先答后报：回了之后私信设计师过目。
// - 转给该定的人：告诉提问人已转，私信设计师（转产品、合规、研发也先经设计师，发给产品必须设计师确认）。
// 设计 agent 一次 1～3 分钟，异步跑，不卡住机器人别的消息；同时最多跑 MAX_RUNNING 个。
// 只用 chat/model.ts 的消息、按钮、表单，Slack 和飞书都能用。
import { actions, btn, chat, ctx, link, list, md, str, urlBtn, type Block, type Btn, type Form, type Incoming, type MsgRef } from "./chat";
import { GENERAL, askDesignAgentAsync, pipelineWids, readQa, type AgentAnswer, type Display } from "./design-agent";
import { addKnowledge } from "./knowledge";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { BASE, loadState, readShadow } from "./store";
import type { State } from "./types";

const MAX_RUNNING = 2;
const STATUS = "正在查需求材料和设计系统…";
/** 设计师在对话里的称呼 */
const DESIGNER = "设计师";

type Deps = { getDesigner: () => Promise<string>; getDm: () => Promise<string> };

/** 对话里上一次问到的需求：同一个对话接着问，不用每次都带编号 */
const threadWid = new Map<string, string>();

function nameOf(wid: string, s: State): string | undefined {
  return s.reviews?.[wid]?.review?.req_name ?? ((readShadow()?.items[wid] as Record<string, any> | undefined)?.name as string | undefined);
}

/** 从问题里认出是哪条需求：先认编号，再认需求名（取最长的那个，避免短名字误中） */
export function findWid(text: string, s: State = loadState()): string | undefined {
  const ids = pipelineWids(s);
  for (const id of ids) {
    const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^\\w])${esc}([^\\w]|$)`).test(text)) return id;
  }
  // 需求名常带【业务线】这类前缀，提问人一般不写；比的时候去掉前缀、空格、大小写
  const t = norm(text);
  let best: { id: string; len: number } | undefined;
  for (const id of ids) {
    const n = norm(nameOf(id, s) ?? "");
    if (n.length >= 4 && t.includes(n) && n.length > (best?.len ?? 0)) best = { id, len: n.length };
  }
  return best?.id;
}
const norm = (x: string) => x.replace(/【[^】]*】|\[[^\]]*\]/g, "").replace(/[\s（）()：:，,]/g, "").toLowerCase();

/** 设计 agent 反问时先记下原来的问题，对方回了之后拼起来再答 */
const pendingQ = new Map<string, string>();
/** 每个对话最近一次回答的问答编号，用来认追问 */
const lastQa = new Map<string, string>();

/** 提问人是谁：设计师本人、产品（在发过问题的产品名单里）、其余按研发算 */
async function askerOf(user: string, deps: Deps, s: State): Promise<string> {
  if (user === (await deps.getDesigner())) return DESIGNER;
  const email = await chat.userEmail(user).catch(() => undefined);
  const pms = new Set(Object.values(s.requests ?? {}).map((r) => r.req?.pm_email?.toLowerCase()).filter(Boolean));
  return email && pms.has(email) ? "产品" : "研发";
}

let running = 0;
const waiting: (() => void)[] = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_RUNNING) await new Promise<void>((r) => waiting.push(r));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

// ---- 回答的样子：一句结论 + 展开 + 档位标记 + 依据 + 设计稿链接 + 好评差评 ----

/** 档位标记：一眼看出这条答案的分量 */
function badge(a: AgentAnswer): string {
  if (a.tier === "answer") return "✅ 有依据，直接答";
  if (a.tier === "answer_report") return `🟡 已答 · ${DESIGNER}会过目`;
  if (a.tier === "ask_back") return "❓ 先确认一下";
  const to = a.route_to ?? DESIGNER;
  return to === DESIGNER ? `↗ 已转给${DESIGNER}` : `↗ 要${to}定 · 先经${DESIGNER}确认再转过去`;
}

/** 依据缩成小标签：📘 设计系统某一节、🧑 设计师答过、📄 需求材料 */
export function basisChip(b: string): string {
  const t = b.replace(/\s+/g, " ").trim();
  const quote = t.match(/「([^」]{1,24})」/)?.[1];
  const date = t.match(/\d{4}-(\d{2}-\d{2})/)?.[1];
  const head = (x: string) => x.split(/[：:；;，,（(]/)[0].trim().slice(0, 18);
  const ds = t.match(/references\/([\w-]+)\.md/)?.[1] ?? (/SKILL\.md/.test(t) ? "目录" : undefined);
  if (t.includes(DESIGNER) && /答过|知识库/.test(t)) return `🧑 ${DESIGNER}${date ? ` ${date}` : ""} 答过`;
  if (ds || /design-system|设计系统/.test(t)) return `📘 ${ds ? `设计系统 · ${ds}` : "设计系统"}${quote ? `「${quote}」` : ""}`;
  if (/需求|预审|决策|索引/.test(t)) return `📄 ${head(t)}`;
  return `• ${head(t)}`;
}

/** 这条需求最近一次出稿的分享页 */
function draftUrl(wid: string): string | undefined {
  const s = loadState();
  const ds = Object.values(s.drafts ?? {}).filter((d) => d.job.work_item_id === wid && d.result?.status === "ok" && d.status !== "redone" && d.result?.share_url);
  return ds.sort((x, y) => (y.result?.finished_at ?? "").localeCompare(x.result?.finished_at ?? ""))[0]?.result?.share_url;
}

/** 表格、卡片、步骤、提醒写成文字（各聊天平台都能显示） */
function displayText(d: Display | undefined): string {
  if (!d) return "";
  const lines: string[] = [];
  if (d.tip) lines.push(`${d.tip.level === "warning" ? "⚠️" : "ℹ️"} *${d.tip.text}*`);
  if (d.table) lines.push(`*${d.table.columns.join(" · ")}*`, ...d.table.rows.map((r) => `• ${r.join(" · ")}`));
  if (d.steps) lines.push(...d.steps.map((t, i) => `${i + 1}. ${t}`));
  if (d.cards)
    lines.push(
      ...d.cards.map((c) => {
        const url = c.wid ? draftUrl(c.wid) : undefined;
        return `• *${c.title}*${c.subtitle ? ` · ${c.subtitle}` : ""}${url ? ` · ${link(url, "看设计稿")}` : ""}${c.body ? `\n  ${c.body}` : ""}`;
      }),
    );
  return lines.join("\n").slice(0, 2900);
}

/** 一条回答：结论、展开、表格等、档位和依据、按钮。settledNote 有值时按钮换成这句（已记下） */
function answerBlocks(a: AgentAnswer, settledNote?: string): Block[] {
  const chips = [...new Set(a.basis.map(basisChip))].slice(0, 9);
  const blocks: Block[] = [md(a.answer)];
  if (a.detail) blocks.push(md(a.detail));
  const extra = displayText(a.display);
  if (extra) blocks.push(md(extra));
  blocks.push(ctx(badge(a), ...chips));
  if (settledNote) {
    blocks.push(ctx(settledNote));
    return blocks;
  }
  const url = a.wid !== GENERAL ? draftUrl(a.wid) : undefined;
  const buttons: Btn[] = [];
  if (url) buttons.push(urlBtn("看设计稿", url));
  // 反问不是回答，不收好评差评
  if (a.tier !== "ask_back") buttons.push(btn("tog_up", "👍 答对了", a.id), btn("tog_down", "👎 没答对", a.id));
  if (buttons.length) blocks.push(actions(buttons));
  return blocks;
}

// ---- 反馈：Tog 持续进化的原料。每条一行，记在数据目录的 agent-feedback.jsonl ----
export const FEEDBACK_LOG = join(BASE, "agent-feedback.jsonl");
export type Feedback = {
  at: string;
  /** 对应问答记录 agent-qa.jsonl 里的 id */
  qa: string;
  /** up / down：提问人点评；note：差评后补的一句；designer_ok / designer_wrong：设计师判；designer_answer：设计师亲自答了；followup：同一对话里接着追问（可能没答清） */
  kind: "up" | "down" | "note" | "designer_ok" | "designer_wrong" | "designer_answer" | "followup";
  by: string;
  /** 差评补的一句、设计师写的该怎么答、追问原文 */
  note?: string;
  /** 设计师判错时，应该是哪一档 */
  tier?: string;
};
function recordFeedback(f: Omit<Feedback, "at">) {
  appendFileSync(FEEDBACK_LOG, `${JSON.stringify({ at: new Date().toISOString(), ...f })}\n`);
  console.log(`[tog] 反馈 ${f.kind} · ${f.qa}`);
}

const LABEL: Record<AgentAnswer["tier"], string> = { answer: "自己答", answer_report: "先答后报", ask_back: "先问清楚", escalate: "转给你" };
/** 「我来答」要知道原问题在哪、谁问的 */
type From = { qa: string; ch: string; ts: string; u: string };

/** 私信设计师的过目卡片；settledNote 有值时按钮换成这句 */
function judgeBlocks(a: AgentAnswer, from: From, settledNote?: string): Block[] {
  const head = a.tier === "escalate" ? `*Tog 转来一个问题*${a.route_to && a.route_to !== DESIGNER ? `（要${a.route_to}定，请你确认后转过去）` : ""}` : "*Tog 先答了，请过目*";
  const lines = [
    head,
    `<@${from.u}> 问（${a.wid === GENERAL ? "没指定需求" : `需求 ${a.wid}`}）：${a.question.slice(0, 300)}`,
    `Tog 回的：${a.answer}`,
    ...(a.to_designer ? [`要你定：${a.to_designer}`] : []),
    ...(a.draft ? [`草稿：${a.draft}`] : []),
    ...(a.error ? ["（设计 agent 出错，没答出来）"] : []),
  ];
  const blocks: Block[] = [md(lines.join("\n")), ctx(`${LABEL[a.tier]} · ${Math.round(a.ms / 1000)} 秒 · 你也可以直接私信 <@${from.u}> 回复`)];
  if (settledNote) blocks.push(ctx(settledNote));
  else
    blocks.push(
      actions([
        btn("tog_answer", "我来答", JSON.stringify(from), a.tier === "escalate"),
        btn("tog_ok", "答得对", JSON.stringify(from)),
        btn("tog_wrong", "判错了", JSON.stringify(from)),
      ]),
    );
  return blocks;
}

/** 私信设计师：先答后报的过目，或者要设计师定 / 帮忙转的 */
async function tellDesigner(deps: Deps, user: string, a: AgentAnswer, anchor: MsgRef) {
  const from: From = { qa: a.id, ch: anchor.channel, ts: anchor.ts, u: user };
  await chat.post(await deps.getDm(), { text: `Tog：${a.question.slice(0, 60)}`, blocks: judgeBlocks(a, from) });
}

/** 答一个问题：认需求 → 设计 agent → 按档回复 / 私信设计师 */
async function handleQuestion(m: Incoming, deps: Deps) {
  const s = loadState();
  const key = `${m.anchor.channel}:${m.anchor.ts}`;
  // 反问后对方可能在同一串里回，也可能在私信里另发一条：两个键都查
  // 同一对话里答过又接着问（不是回它的反问）：可能第一次没答清，记一笔
  const prev = lastQa.get(m.convo);
  const before = pendingQ.get(key) ?? pendingQ.get(m.convo);
  if (prev && !before) recordFeedback({ qa: prev, kind: "followup", by: m.user, note: m.text.slice(0, 500) });
  pendingQ.delete(key);
  pendingQ.delete(m.convo);
  const found = findWid(m.text, s) ?? (before ? findWid(before, s) : undefined);
  if (found) threadWid.set(m.convo, found);
  // 认不出需求也不回问：交给设计 agent，通用问题按设计系统答，它觉得非问不可才问
  const wid = found ?? threadWid.get(m.convo) ?? GENERAL;
  const text = before ? `${before}\n（补充：${m.text}）` : m.text;
  // 先回一条「正在查…」，答完在同一条上换成回答
  const placeholder = await chat.post(m.anchor.channel, { text: STATUS, blocks: [ctx(`⏳ ${STATUS}一般 1～3 分钟`)] }, m.anchor).catch(() => undefined);
  await chat.setStatus(m, STATUS);
  // Slack 的「正在思考」两分钟左右会自己消失，设计 agent 常常要更久，隔一会儿续上
  const keep = setInterval(() => void chat.setStatus(m, STATUS), 90_000);
  const say = async (msg: { text: string; blocks: Block[] }) => {
    if (placeholder) await chat.update(placeholder, msg);
    else await chat.post(m.anchor.channel, msg, m.anchor);
  };
  try {
    const asker = await askerOf(m.user, deps, s);
    const a = await slot(() => askDesignAgentAsync(wid, text, asker, { chain: m.convo.replace(/[^\w.-]/g, "") }));
    console.log(`[tog] ${asker} · ${wid === GENERAL ? "没指定需求" : `需求 ${wid}`} · ${a.tier} · ${Math.round(a.ms / 1000)}s${a.error ? " · 出错" : ""}`);
    lastQa.set(m.convo, a.id);
    // 它反问了：记下这次的问题，对方回的那句拼上再答
    if (a.tier === "ask_back") for (const k of [key, m.convo]) pendingQ.set(k, text.slice(0, 2000));
    await say({ text: a.answer, blocks: answerBlocks(a) });
    if ((a.tier === "answer_report" || a.tier === "escalate") && asker !== DESIGNER) await tellDesigner(deps, m.user, a, m.anchor);
  } catch (err) {
    console.error("[tog]", err);
    await say({ text: `这个问题我这边没答好，已经转给${DESIGNER}。`, blocks: [md(`这个问题我这边没答好，已经转给${DESIGNER}。`)] }).catch(() => undefined);
    await chat
      .sendText(await deps.getDm(), `Tog 答 <@${m.user}> 的问题时出错了（需求 ${wid}）：${text.slice(0, 300)}\n${String(err).slice(0, 300)}`)
      .catch(() => undefined);
  } finally {
    clearInterval(keep);
    await chat.setStatus(m, "");
  }
}

const qaOf = (id: string) => readQa().find((x) => x.id === id);

/** 知识库范围：这条需求 / 通用。没指定需求的问题只能存成通用 */
function scopeOptions(wid: string) {
  const own = { text: `只适用于这条需求（${wid}）`, value: wid };
  const general = { text: "通用：所有需求都适用", value: GENERAL };
  return wid === GENERAL ? [general] : [own, general];
}

const TIERS = ["自己答", "先答后报", "先问清楚", `转给${DESIGNER}`, "转给产品", "转给合规", "转给研发"];

/** 接上私信提问和所有反馈按钮 */
export function registerTog(deps: Deps) {
  chat.onMessage((m) => handleQuestion(m, deps));

  // ---- 提问人的好评差评：点了就记下、按钮换成一句话 ----
  chat.onAction("tog_up", async (a) => {
    recordFeedback({ qa: a.value, kind: "up", by: a.user });
    const qa = qaOf(a.value);
    if (qa && a.ref) await chat.update(a.ref, { text: qa.answer, blocks: answerBlocks(qa, "👍 已记下，谢谢") });
  });
  chat.onAction("tog_down", async (a) => {
    recordFeedback({ qa: a.value, kind: "down", by: a.user });
    const qa = qaOf(a.value);
    if (qa && a.ref) await chat.update(a.ref, { text: qa.answer, blocks: answerBlocks(qa, `👎 已记下，${DESIGNER}会看到`) });
    // 答错的已经到了提问人手里，设计师要马上知道；补一句是可选的
    if (a.user !== (await deps.getDesigner()))
      await chat.sendText(await deps.getDm(), `<@${a.user}> 说 Tog 有一条没答对（问答 ${a.value}）：${qa?.question.slice(0, 200) ?? ""}`).catch(() => undefined);
    const form: Form = {
      id: "tog_down_note",
      title: "哪里没答对",
      submit: "提交",
      close: "不写了",
      meta: a.value,
      fields: [{ t: "text", id: "note", label: "补一句（可不填）", multiline: true, optional: true, placeholder: "比如：规范里不是这么写的 / 我问的是另一个页面" }],
    };
    await chat.openForm(a, form).catch(() => undefined);
  });
  chat.onSubmit("tog_down_note", {
    run: async (sub) => {
      const note = str(sub.values, "note");
      if (!note) return;
      recordFeedback({ qa: sub.meta, kind: "note", by: sub.user, note });
      if (sub.user !== (await deps.getDesigner())) await chat.sendText(await deps.getDm(), `<@${sub.user}> 补充（问答 ${sub.meta}）：${note}`).catch(() => undefined);
    },
  });

  // ---- 设计师过目：答得对 / 我来答 / 判错了 ----
  const parse = (v: string) => JSON.parse(v || "{}") as From;
  /** 弹框提交后要把私信里那张卡片的按钮换掉：卡片位置一起带进表单 */
  type Meta = From & { card?: MsgRef };

  chat.onAction("tog_ok", async (a) => {
    const from = parse(a.value);
    recordFeedback({ qa: from.qa, kind: "designer_ok", by: a.user });
    const qa = qaOf(from.qa);
    if (qa && a.ref) await chat.update(a.ref, { text: "已记下", blocks: judgeBlocks(qa, from, "✓ 你判了：答得对") });
  });

  // 设计师亲自答：存进知识库，可选由 Tog 转达给提问人
  chat.onAction("tog_answer", async (a) => {
    const from = parse(a.value);
    const qa = qaOf(from.qa);
    if (!qa) return;
    const meta: Meta = { ...from, card: a.ref };
    await chat.openForm(a, {
      id: "tog_answer_submit",
      title: "我来答",
      submit: "提交",
      close: "取消",
      meta: JSON.stringify(meta),
      fields: [
        { t: "ctx", texts: [`<@${from.u}> 问：${qa.question.slice(0, 500)}`] },
        { t: "text", id: "answer", label: "你的回答", multiline: true, initial: (qa.draft ?? (qa.tier === "answer_report" ? qa.answer : "")).slice(0, 2900) },
        { t: "radio", id: "scope", label: "存进知识库，下次同类问题 Tog 直接答", options: scopeOptions(qa.wid), initial: scopeOptions(qa.wid)[0].value },
        { t: "checks", id: "send", label: "发给提问人", options: [{ text: "由 Tog 在原对话里转达", value: "send" }], initial: ["send"], optional: true },
      ],
    });
  });
  chat.onSubmit("tog_answer_submit", {
    validate: (sub) => (str(sub.values, "answer") ? undefined : { answer: "写上你的回答" }),
    run: async (sub) => {
      const m = JSON.parse(sub.meta) as Meta;
      const answer = str(sub.values, "answer")!;
      const qa = qaOf(m.qa);
      if (!qa) return;
      const scope = str(sub.values, "scope") ?? qa.wid;
      const send = list(sub.values, "send").length > 0;
      addKnowledge({ wid: scope, question: qa.question, answer, by: DESIGNER, qa: qa.id });
      recordFeedback({ qa: qa.id, kind: "designer_answer", by: sub.user, note: answer });
      if (send) await chat.post(m.ch, { text: `${DESIGNER}答：${answer}`, blocks: [md(`*${DESIGNER}答：*${answer}`)] }, { channel: m.ch, ts: m.ts }).catch((err) => console.error("[tog] 转达失败", err));
      const where = scope === GENERAL ? "通用" : "这条需求";
      if (m.card) await chat.update(m.card, { text: "已答", blocks: judgeBlocks(qa, m, `✓ 你答了${send ? " · 已转达给提问人" : ""} · 已存进知识库（${where}）`) });
    },
  });

  chat.onAction("tog_wrong", async (a) => {
    const from = parse(a.value);
    const qa = qaOf(from.qa);
    const meta: Meta = { ...from, card: a.ref };
    await chat.openForm(a, {
      id: "tog_wrong_submit",
      title: "Tog 判错了",
      submit: "提交",
      close: "取消",
      meta: JSON.stringify(meta),
      fields: [
        { t: "radio", id: "tier", label: "应该是哪一档", options: TIERS.map((t) => ({ text: t, value: t })) },
        { t: "text", id: "note", label: "该怎么答（可不填）", multiline: true, optional: true, placeholder: "写了会存进知识库，也会变成考题的标准答案" },
        { t: "radio", id: "scope", label: "存进知识库的范围", options: scopeOptions(qa?.wid ?? GENERAL), initial: scopeOptions(qa?.wid ?? GENERAL)[0].value },
      ],
    });
  });
  chat.onSubmit("tog_wrong_submit", {
    validate: (sub) => (str(sub.values, "tier") ? undefined : { tier: "选一档" }),
    run: async (sub) => {
      const m = JSON.parse(sub.meta) as Meta;
      const tier = str(sub.values, "tier");
      const note = str(sub.values, "note");
      recordFeedback({ qa: m.qa, kind: "designer_wrong", by: sub.user, tier, note });
      const qa = qaOf(m.qa);
      if (note && qa) addKnowledge({ wid: str(sub.values, "scope") ?? qa.wid, question: qa.question, answer: note, by: DESIGNER, qa: qa.id });
      if (qa && m.card) await chat.update(m.card, { text: "已记下", blocks: judgeBlocks(qa, m, `✗ 你判了：应该${tier ?? ""}${note ? " · 已存进知识库" : ""}`) });
    },
  });
}
