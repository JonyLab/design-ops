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

export type Block =
  /** 正文 */
  | { t: "md"; text: string }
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
  /** 同事列表（转交时按姓名 / 邮箱搜），拿不到时返回空数组 */
  listPeople(): Promise<{ name: string; email: string; title: string }[]>;
  /** 和某人的私聊会话 id */
  dm(userId: string): Promise<string>;
  /** to 可以是会话 id，也可以是用户 id */
  post(to: string, msg: Msg): Promise<MsgRef>;
  update(ref: MsgRef, msg: Msg): Promise<void>;
  /** 在某条消息下回复一句（Slack 是消息串，飞书是引用回复） */
  reply(ref: MsgRef, text: string): Promise<void>;
  sendText(to: string, text: string): Promise<void>;
  /** 发几张截图，失败时抛错 */
  uploadImages(to: string, files: string[], comment: string): Promise<void>;
  /** 打开这条消息的链接（拿不到时返回 undefined） */
  permalink(ref: MsgRef): Promise<string | undefined>;
  /** 点了按钮以后打开表单（Slack 弹框；飞书发一张表单卡片） */
  openForm(ctx: ActionCtx, form: Form): Promise<void>;
  onAction(action: string | RegExp, fn: (a: ActionCtx) => Promise<void>): void;
  onSubmit(form: string, h: SubmitHandler): void;
  start(): Promise<void>;
}

// ---- 写 ui.ts 用的小工具 ----
export const md = (text: string): Block => ({ t: "md", text });
export const ctx = (...texts: string[]): Block => ({ t: "ctx", texts: texts.filter(Boolean) });
export const btn = (action: string, text: string, value: string, primary = false): Btn => ({ action, text, value, primary });
export const urlBtn = (text: string, url: string): Btn => ({ action: "open_link", text, url });
export const actions = (buttons: Btn[], more?: { action: string; options: [string, string][] }): Block => ({ t: "actions", buttons, more });
export const link = (url: string | undefined, label: string) => (url ? `<${url}|${label}>` : "");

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
