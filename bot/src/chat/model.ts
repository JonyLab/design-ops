// 和聊天平台无关的消息、表单描述。ui.ts 只产出这些，各平台适配器（slack.ts、feishu.ts）负责画成自己的样子。
//
// 文字里的标记统一用这几种，适配器各自转换：
//   *粗体*　　<https://链接|显示文字>　　<@用户 id>（提到某人）　　`代码`　　```代码块```
import type { MsgRef } from "../types";

export type { MsgRef };

export type Btn = {
  /** 点了以后触发的操作名（onAction 注册的名字）；有 url 的按钮只是打开链接，不触发操作 */
  action: string;
  text: string;
  value?: string;
  url?: string;
  primary?: boolean;
};

/** 表格的一格：纯文字，或带链接 / 加粗 */
export type Cell = string | { text: string; url?: string; bold?: boolean };

export type Block =
  /** 正文 */
  | { t: "md"; text: string }
  /** 消息顶部的卡片：标题、副标题、一句结论，links 是卡片上的链接按钮（只用 url 按钮） */
  | { t: "card"; title: string; subtitle?: string; body?: string; links?: Btn[] }
  /** 表格（一条消息最多一个） */
  | { t: "table"; columns: string[]; rows: Cell[][] }
  /** 圆点或编号列表 */
  | { t: "list"; items: string[]; ordered?: boolean }
  /** 小号灰字（多段用 · 连起来） */
  | { t: "ctx"; texts: string[] }
  /** 一行按钮，more 是收进「⋯」的选项：[显示文字, 值]，选了以后触发 more.action，value 是选项的值 */
  | { t: "actions"; buttons: Btn[]; more?: { action: string; options: [string, string][] } };

export type Msg = {
  /** 通知栏、列表里看到的一行摘要 */
  text: string;
  blocks: Block[];
};

export type Opt = { text: string; value: string; desc?: string };

export type Field =
  | { t: "md"; text: string }
  | { t: "ctx"; texts: string[] }
  | { t: "text"; id: string; label: string; multiline?: boolean; initial?: string; placeholder?: string; optional?: boolean; hint?: string }
  | { t: "checks"; id: string; label: string; options: Opt[]; initial?: string[]; optional?: boolean; hint?: string }
  | { t: "radio"; id: string; label: string; options: Opt[]; initial?: string; optional?: boolean };

export type Form = {
  /** 提交时触发的名字（onSubmit 注册的名字）；不填就是只读的说明框，没有提交按钮 */
  id?: string;
  title: string;
  submit?: string;
  close?: string;
  /** 原样带回给 onSubmit 的字符串，例如需求编号 */
  meta?: string;
  fields: Field[];
};

/** 表单提交上来的值：文本框、单选是字符串，多选是字符串数组 */
export type Values = Record<string, string | string[] | undefined>;

export type ActionCtx = {
  action: string;
  /** 按钮的 value，或「⋯」里选中的那一项的值 */
  value: string;
  /** 点按钮的人 */
  user: string;
  /** 按钮所在的消息 */
  ref?: MsgRef;
  /** 平台内部用来打开表单的凭据（Slack 的 trigger_id） */
  trigger?: string;
};

/** 有人私信机器人（Tog 代理对话用） */
export type Incoming = {
  user: string;
  text: string;
  /** 回复挂在哪条消息下：Slack 是对话串或这条问题，飞书是这条问题（引用回复） */
  anchor: MsgRef;
  /** 同一段对话的键：记「上次问到哪条需求」「反问后等对方补充」用 */
  convo: string;
};

export type Submission = { form: string; meta: string; values: Values; user: string };
/** 字段 id → 错误提示 */
export type FormErrors = Record<string, string>;

export type SubmitHandler = {
  /** 先校验，返回错误就不提交（要快，平台要求几秒内回应） */
  validate?: (s: Submission) => FormErrors | undefined;
  run: (s: Submission) => Promise<void>;
};

export interface Messenger {
  /** 给人看的平台名，例如「Slack」「飞书」 */
  readonly name: string;
  userByEmail(email: string): Promise<{ id: string; name?: string } | undefined>;
  /** 反查邮箱（认提问人是不是产品），拿不到时返回 undefined */
  userEmail(userId: string): Promise<string | undefined>;
  /** 同事列表（转交时按姓名 / 邮箱搜），拿不到时返回空数组 */
  listPeople(): Promise<{ name: string; email: string; title: string }[]>;
  /** 和某人的私聊会话 id */
  dm(userId: string): Promise<string>;
  /** to 可以是会话 id，也可以是用户 id；给了 thread 就挂在那条消息下面（Slack 是消息串，飞书是引用回复） */
  post(to: string, msg: Msg, thread?: MsgRef): Promise<MsgRef>;
  update(ref: MsgRef, msg: Msg): Promise<void>;
  /** 在某条消息下回复一句（Slack 是消息串，飞书是引用回复） */
  reply(ref: MsgRef, text: string): Promise<void>;
  sendText(to: string, text: string): Promise<void>;
  /** 发几张截图，失败时抛错；给了 thread 就挂在那条消息下面 */
  uploadImages(to: string, files: string[], comment: string, thread?: MsgRef): Promise<void>;
  /** 打开这条消息的链接（拿不到时返回 undefined） */
  permalink(ref: MsgRef): Promise<string | undefined>;
  /** 点了按钮以后打开表单（Slack 弹框；飞书发一张表单卡片） */
  openForm(ctx: ActionCtx, form: Form): Promise<void>;
  onAction(action: string | RegExp, fn: (a: ActionCtx) => Promise<void>): void;
  onSubmit(form: string, h: SubmitHandler): void;
  /** 有人私信机器人：只收真人发的文字，不收机器人自己的消息 */
  onMessage(fn: (m: Incoming) => Promise<void>): void;
  /** 回答前显示「正在查…」这类状态；空字符串清掉。平台不支持时什么都不做 */
  setStatus(m: Incoming, status: string): Promise<void>;
  start(): Promise<void>;
}

// ---- 写 ui.ts 用的小工具 ----
export const md = (text: string): Block => ({ t: "md", text });
export const ctx = (...texts: string[]): Block => ({ t: "ctx", texts: texts.filter(Boolean) });
export const btn = (action: string, text: string, value: string, primary = false): Btn => ({ action, text, value, primary });
export const urlBtn = (text: string, url: string): Btn => ({ action: "open_link", text, url });
export const actions = (buttons: Btn[], more?: { action: string; options: [string, string][] }): Block => ({ t: "actions", buttons, more });
export const link = (url: string | undefined, label: string) => (url ? `<${url}|${label}>` : "");
export const card = (title: string, subtitle?: string, body?: string, links: [string, string | undefined][] = []): Block => ({
  t: "card",
  title,
  subtitle,
  body,
  links: links.filter(([, u]) => u).slice(0, 3).map(([text, u]) => urlBtn(text, u!)),
});
export const table = (columns: string[], rows: Cell[][]): Block => ({ t: "table", columns, rows });
export const bullets = (items: string[], ordered = false): Block => ({ t: "list", items, ordered });
/** 卡片、表格、列表在不支持的平台上写成文字 */
export function blockText(b: Block): string {
  const cellText = (c: Cell) => (typeof c === "string" ? c : c.url ? `<${c.url}|${c.text}>` : c.bold ? `*${c.text}*` : c.text);
  if (b.t === "md") return b.text;
  if (b.t === "ctx") return b.texts.join(" · ");
  if (b.t === "card")
    return [`*${b.title}*${b.subtitle ? ` · ${b.subtitle}` : ""}`, b.body ?? "", (b.links ?? []).map((l) => link(l.url, l.text)).join(" · ")].filter(Boolean).join("\n");
  if (b.t === "table") return [`*${b.columns.join(" · ")}*`, ...b.rows.map((r) => `• ${r.map(cellText).join(" · ")}`)].join("\n");
  if (b.t === "list") return b.items.map((x, i) => `${b.ordered ? `${i + 1}.` : "•"} ${x}`).join("\n");
  return "";
}

/** 取表单里的一个文本值 */
export const str = (v: Values, id: string): string | undefined => {
  const x = v[id];
  const s = Array.isArray(x) ? x[0] : x;
  return s?.trim() ? s : undefined;
};
/** 取表单里的多选值 */
export const list = (v: Values, id: string): string[] => {
  const x = v[id];
  return Array.isArray(x) ? x : x ? [x] : [];
};
