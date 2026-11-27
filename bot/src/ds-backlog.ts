// 设计系统待优化：每周一定时任务「设计系统待优化周整理」（ds-backlog-weekly）把整理好的清单写进 outbox/ds_backlog-*.json，
// 机器人私信设计师过目（每条可改标题、说明，可去掉），点「提进 Meegle」才排 Meegle 回写，建成「个人需求」（Personal Tasks）。
// 已经提过的问题又在新需求里出现：不重复建单，在原单下追加一条评论。
// 状态（进行中 / 已完成）跟着看板「刷新」的 Meegle 同步一起拉。
import { actions, btn, chat, ctx, list, md, str, type Block, type Field, type Form } from "./chat";
import { join } from "node:path";
import { MEEGLE_OPS, kickMeegle } from "./meegle";
import { loadState, logEvent, meegleUrl, stamp, trunc, writeJsonAtomic } from "./store";
import type { DsBatch, DsGap, DsItem, MeegleOp, MeegleOpResult, MsgRef, State } from "./types";

export const DS_PREFIX = "【设计系统】";
const MEEGLE_URL = (id: string) => meegleUrl(id) ?? "";
const SRC: Record<DsGap["evidence"][number]["source"], string> = { canvas: "出稿缺口", ux_check: "体验体检", tog: "Tog 答问", audit: "设计系统自查" };

type Deps = {
  post(channel: string, text: string, blocks: Block[]): Promise<MsgRef>;
  update(ref: MsgRef | undefined, text: string, blocks: Block[]): Promise<unknown>;
  getDm(): Promise<string>;
  withState<T>(fn: (s: State) => Promise<T>): Promise<T>;
};

const store = (s: State) => (s.ds_backlog ??= { batches: {}, items: {} });
const reqCount = (g: DsGap) => new Set(g.evidence.map((e) => e.wid ?? e.req).filter(Boolean)).size;

function evidenceLine(ev: DsGap["evidence"]): string {
  const by = new Map<string, string[]>();
  for (const e of ev) {
    const k = SRC[e.source] ?? e.source;
    const where = e.req ? trunc(e.req, 14) : e.source === "audit" ? "设计系统" : "";
    if (where) (by.get(k) ?? by.set(k, []).get(k)!).push(where);
  }
  return [...by.entries()].map(([k, v]) => `${k}：${[...new Set(v)].join("、")}`).join(" · ");
}

const STATUS: Record<DsItem["status"], string> = { queued: "⏳ 建单中", filed: "✅ 已提", failed: "⚠️ 没建上", dropped: "已去掉" };

/** 每周清单消息：待过目时一个主按钮「提进 Meegle」；提完后每条显示状态和 Meegle 链接 */
export function dsBatchBlocks(b: DsBatch, s: State): Block[] {
  const items = store(s).items;
  const head =
    b.status === "pending"
      ? `*🧩 设计系统待优化 · ${b.id}*\n这周整理出 ${b.items.length} 条${b.also?.length ? `，另有 ${b.also.length} 条之前提过的又出现在新需求里（会在原单下追加评论）` : ""}。点「提进 Meegle」先预览，可以改、可以去掉。`
      : b.status === "skipped"
        ? `*🧩 设计系统待优化 · ${b.id}*\n这周不提了（或已被新一周的清单代替）。`
        : `*🧩 设计系统待优化 · ${b.id}*`;
  const blocks: Block[] = [md(head)];
  b.items.forEach((g, i) => {
    const it = items[g.id];
    const st = b.status === "sent" && it && it.batch === b.id ? `  ${STATUS[it.status]}${it.meegle_id ? ` <${MEEGLE_URL(it.meegle_id)}|在 Meegle 里看>` : ""}${it.meegle_error ? `（${trunc(it.meegle_error, 60)}）` : ""}` : "";
    const title = it?.batch === b.id ? it.title : g.title;
    blocks.push(md(`*${i + 1}. ${title}*　\`${g.kind}\` · ${g.priority} · ${reqCount(g) || 1} 个需求${st}\n${trunc(it?.batch === b.id ? it.detail : g.detail, 400)}`));
    const ev = evidenceLine(g.evidence);
    if (ev) blocks.push(ctx(trunc(ev, 2900)));
  });
  if (b.also?.length) {
    const lines = b.also.map((a) => {
      const it = items[a.id];
      return `• ${it ? (it.meegle_id ? `<${MEEGLE_URL(it.meegle_id)}|${it.title}>` : it.title) : a.id}：${evidenceLine(a.evidence)}`;
    });
    blocks.push(md(`*之前提过、这周又出现的*\n${lines.join("\n")}`));
  }
  if (b.status === "pending") blocks.push(actions([btn("ds_file", "提进 Meegle", b.id, true), btn("ds_skip", "这周不提", b.id)]));
  return blocks;
}

/** 预览表单：每条一个「提这条」勾选、标题、说明 */
export function dsModal(b: DsBatch): Form {
  const fields: Field[] = [md(`将建成 Meegle 需求：下个迭代、提出方「设计」，标题前加「${DS_PREFIX}」。去掉勾选的这条以后也不再提。`) as Field];
  b.items.forEach((g, i) => {
    fields.push({ t: "checks", id: `k${i}`, label: `${i + 1}. ${g.kind} · ${g.priority}`, options: [{ text: "提这条", value: "1" }], initial: ["1"], optional: true });
    fields.push({ t: "text", id: `t${i}`, label: "标题", initial: g.title });
    fields.push({ t: "text", id: `d${i}`, label: "问题和建议", multiline: true, initial: g.detail });
  });
  return { id: "ds_file_submit", meta: b.id, title: "提进 Meegle 前预览", submit: "提进 Meegle", close: "取消", fields };
}

/** 定时任务写来的清单：存下、私信过目。同一周重复写只更新还没过目的那份 */
export async function ingestDsBacklog(s: State, raw: DsBatch, deps: Deps) {
  const st = store(s);
  const known = st.items;
  const items = (raw.items ?? []).filter((g) => g?.id && g.title && !known[g.id]).slice(0, 5);
  const also = (raw.also ?? []).filter((a) => known[a.id]?.status === "filed" && a.evidence?.length);
  const old = st.batches[raw.id];
  if (old && old.status !== "pending") return;
  const b: DsBatch = { id: raw.id, at: new Date().toISOString(), items, also, status: "pending", msg: old?.msg };
  st.batches[raw.id] = b;
  // 之前没过目的清单作废：新清单会重新列出还没处理的条目
  for (const x of Object.values(st.batches)) {
    if (x.id === b.id || x.status !== "pending") continue;
    x.status = "skipped";
    if (x.msg) await deps.update(x.msg, `设计系统待优化 · ${x.id}`, dsBatchBlocks(x, s)).catch(() => {});
  }
  logEvent({ type: "ds_backlog", batch: b.id, items: items.map((g) => g.id), also: also.map((a) => a.id) });
  if (!items.length && !also.length) return;
  const text = `设计系统待优化 · ${b.id}：${items.length} 条待过目`;
  if (b.msg) await deps.update(b.msg, text, dsBatchBlocks(b, s));
  else b.msg = await deps.post(await deps.getDm(), text, dsBatchBlocks(b, s));
}

function bodyOf(g: DsGap, detail: string, batch: string): string {
  const ev = g.evidence.map((e) => `- ${SRC[e.source] ?? e.source}${e.req ? `「${e.req}」` : ""}${e.wid && /^\d+$/.test(e.wid) ? `（[${e.wid}](${MEEGLE_URL(e.wid)})）` : ""}：${e.text}`);
  return [`**类型**：${g.kind}`, "", detail, "", "**出现在**", ...ev, "", `_设计周整理 ${batch} · 设计师过目后提交_`].join("\n");
}

/** 确认提交：勾了的建单，没勾的记为去掉；之前提过又出现的在原单下追加评论 */
export function fileDsBatch(s: State, batchId: string, edits: { keep: boolean; title: string; detail: string }[]): number {
  const st = store(s);
  const b = st.batches[batchId];
  if (!b || b.status !== "pending") throw new Error("这份清单已经处理过了");
  const at = new Date().toISOString();
  let n = 0;
  b.items.forEach((g, i) => {
    const e = edits[i] ?? { keep: true, title: g.title, detail: g.detail };
    const title = e.title.trim() || g.title;
    const detail = e.detail.trim() || g.detail;
    const base: DsItem = { id: g.id, title, kind: g.kind, detail, priority: g.priority, hits: reqCount(g) || 1, batch: b.id, status: "dropped", at };
    if (!e.keep) {
      st.items[g.id] = base;
      return;
    }
    const opId = `ds-${g.id}-${stamp()}`;
    const op: MeegleOp = {
      id: opId,
      work_item_id: "",
      req_name: title,
      create: { name: `${DS_PREFIX}${title}`, description: bodyOf(g, detail, b.id), priority: g.priority },
      created_at: at,
    };
    writeJsonAtomic(join(MEEGLE_OPS, `${opId}.json`), op);
    st.items[g.id] = { ...base, status: "queued", op_id: opId };
    n++;
  });
  for (const a of b.also ?? []) {
    const it = st.items[a.id];
    if (!it?.meegle_id) continue;
    const opId = `ds-${a.id}-c-${stamp()}`;
    const lines = a.evidence.map((e) => `- ${SRC[e.source] ?? e.source}${e.req ? `「${e.req}」` : ""}：${e.text}`);
    const op: MeegleOp = { id: opId, work_item_id: it.meegle_id, req_name: it.title, comment: { content: [`设计周整理 ${b.id}：这个问题又出现在新需求里`, ...lines].join("\n") }, created_at: at };
    writeJsonAtomic(join(MEEGLE_OPS, `${opId}.json`), op);
    it.hits += new Set(a.evidence.map((e) => e.wid ?? e.req).filter(Boolean)).size;
  }
  b.status = "sent";
  logEvent({ type: "ds_backlog_filed", batch: b.id, filed: n, dropped: b.items.length - n });
  return n;
}

/** Meegle 回写结果：是设计系统待优化的单就处理掉、返回 true */
export async function applyDsResult(s: State, r: MeegleOpResult, deps: Deps): Promise<boolean> {
  if (!r.id.startsWith("ds-")) return false;
  const st = store(s);
  const it = Object.values(st.items).find((x) => x.op_id === r.id);
  if (it) {
    if (r.status === "ok" && r.created_id) {
      Object.assign(it, { status: "filed", meegle_id: String(r.created_id), filed_at: r.finished_at ?? new Date().toISOString(), meegle_error: undefined });
    } else {
      Object.assign(it, { status: "failed", meegle_error: r.error ?? String(r.create ?? "没建上") });
    }
    const b = st.batches[it.batch];
    if (b?.msg) await deps.update(b.msg, `设计系统待优化 · ${b.id}`, dsBatchBlocks(b, s)).catch(() => {});
  }
  return true;
}

/** 重试没建上的：重新排一次建单 */
export function retryDsItem(s: State, id: string): string {
  const st = store(s);
  const it = st.items[id];
  const b = it && st.batches[it.batch];
  const g = b?.items.find((x) => x.id === id);
  if (!it || !g || it.status !== "failed") throw new Error("这条不需要重试");
  const opId = `ds-${id}-${stamp()}`;
  const op: MeegleOp = { id: opId, work_item_id: "", req_name: it.title, create: { name: `${DS_PREFIX}${it.title}`, description: bodyOf(g, it.detail, b.id), priority: it.priority }, created_at: new Date().toISOString() };
  writeJsonAtomic(join(MEEGLE_OPS, `${opId}.json`), op);
  Object.assign(it, { status: "queued", op_id: opId, meegle_error: undefined });
  return `「${trunc(it.title, 16)}」重新排队建单`;
}

/** 看板刷新时一起同步状态的单：wid 用 ds:<id> 区分 */
export function dsSyncItems(s: State) {
  return Object.values(s.ds_backlog?.items ?? {})
    .filter((x) => x.meegle_id && x.status === "filed")
    .map((x) => ({ wid: `ds:${x.id}`, mid: x.meegle_id!, watch_done: false }));
}
export function applyDsSync(s: State, wid: string, nodes: { name: string }[] | undefined, at: string): boolean {
  if (!wid.startsWith("ds:")) return false;
  const it = s.ds_backlog?.items[wid.slice(3)];
  if (it && Array.isArray(nodes)) Object.assign(it, { meegle_node: nodes.map((n) => n.name).join("、") || "Finished", meegle_node_at: at });
  return true;
}

export function registerDs(deps: Deps) {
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
      kickMeegle();
    },
  });
}
