// Slack 适配器：Socket Mode，不需要公网地址。需要的 token：SLACK_BOT_TOKEN（xoxb-）、SLACK_APP_TOKEN（xapp-）。
import { App, type BlockAction, type ViewSubmitAction } from "@slack/bolt";
import type { Button, KnownBlock, Option, Overflow, View } from "@slack/types";
import { basename } from "node:path";
import { trunc } from "../store";
import type { ActionCtx, Block, Field, Form, Messenger, Msg, MsgRef, SubmitHandler, Values } from "./model";

// Slack 的 *粗体* 紧挨中文时不生效，两边补零宽空格
const zw = (t: string) => t.replace(/\*([^*\n]+)\*/g, "​*$1*​");
const mdBlock = (text: string): KnownBlock => ({ type: "section", text: { type: "mrkdwn", text: trunc(zw(text), 2900) } });
// 空的 context 会让整条消息发不出去，没有内容时放一个空格
const ctxBlock = (texts: string[]): KnownBlock => {
  const t = texts.filter(Boolean).slice(0, 10);
  return { type: "context", elements: (t.length ? t : [" "]).map((x) => ({ type: "mrkdwn" as const, text: trunc(zw(x), 2900) })) };
};
const pt = (text: string, n = 75) => ({ type: "plain_text" as const, text: trunc(text, n) });
/** Slack 多选框一组最多 10 项，多的拆成几组，提交时再合起来 */
const CHUNK = 10;
const SEP = "__";

type Cell = Extract<Block, { t: "table" }>["rows"][number][number];
const cell = (c: Cell) => {
  const x = typeof c === "string" ? { text: c } : c;
  const text = trunc(x.text || "—", 200);
  if (!("url" in x && x.url) && !("bold" in x && x.bold)) return { type: "raw_text", text };
  return {
    type: "rich_text",
    elements: [{ type: "rich_text_section", elements: ["url" in x && x.url ? { type: "link", url: x.url, text } : { type: "text", text, style: { bold: true } }] }],
  };
};

export function renderBlocks(blocks: Block[]): KnownBlock[] {
  return blocks.map((b, bi): KnownBlock => {
    if (b.t === "md") return mdBlock(b.text);
    if (b.t === "ctx") return ctxBlock(b.texts);
    // 卡片、表格、列表是 Slack 2025 年后的新零件，@slack/types 里还没有类型
    if (b.t === "card") {
      const links = (b.links ?? []).filter((l) => l.url).map((l, i) => ({ type: "button", action_id: `open_link_card_${bi}_${i}`, url: l.url, text: pt(l.text) }));
      return {
        type: "card",
        title: { type: "mrkdwn", text: trunc(b.title, 150) },
        ...(b.subtitle ? { subtitle: { type: "mrkdwn", text: trunc(b.subtitle, 150) } } : {}),
        ...(b.body ? { body: { type: "mrkdwn", text: trunc(b.body, 200) } } : {}),
        ...(links.length ? { actions: links } : {}),
      } as unknown as KnownBlock;
    }
    if (b.t === "table")
      return {
        type: "table",
        column_settings: b.columns.map(() => ({ is_wrapped: true })),
        rows: [b.columns.map((c) => cell({ text: c, bold: true })), ...b.rows.slice(0, 99).map((r) => b.columns.map((_, i) => cell(r[i] ?? "")))],
      } as unknown as KnownBlock;
    if (b.t === "list")
      return {
        type: "rich_text",
        elements: [
          { type: "rich_text_list", style: b.ordered ? "ordered" : "bullet", elements: b.items.map((t) => ({ type: "rich_text_section", elements: [{ type: "text", text: trunc(t, 400) }] })) },
        ],
      } as unknown as KnownBlock;
    const elements: (Button | Overflow)[] = b.buttons.slice(0, 4).map((x, i) =>
      x.url
        ? { type: "button", action_id: `open_link_${bi}_${i}`, url: x.url, text: pt(x.text) }
        : { type: "button", action_id: x.action, value: x.value ?? "", text: pt(x.text), ...(x.primary ? { style: "primary" as const } : {}) },
    );
    if (b.more?.options.length)
      elements.push({
        type: "overflow",
        action_id: b.more.action,
        options: b.more.options.slice(0, 5).map(([text, value]) => ({ text: pt(text), value })),
      });
    return { type: "actions", elements };
  });
}

function renderField(f: Field): KnownBlock[] {
  if (f.t === "md") return [mdBlock(f.text)];
  if (f.t === "ctx") return [ctxBlock(f.texts)];
  const base = { type: "input" as const, optional: !!f.optional, ...(f.t !== "radio" && f.hint ? { hint: pt(f.hint, 150) } : {}) };
  if (f.t === "text")
    return [
      {
        ...base,
        block_id: f.id,
        label: pt(f.label, 2000),
        element: {
          type: "plain_text_input",
          action_id: "v",
          multiline: !!f.multiline,
          ...(f.initial ? { initial_value: f.initial } : {}),
          ...(f.placeholder ? { placeholder: pt(f.placeholder, 150) } : {}),
        },
      },
    ];
  const opt = (o: { text: string; value: string; desc?: string }): Option => ({
    text: pt(o.text),
    value: o.value,
    ...(o.desc ? { description: pt(o.desc) } : {}),
  });
  if (f.t === "radio") {
    const options = f.options.map(opt);
    const initial = options.find((o) => o.value === f.initial);
    return [{ ...base, block_id: f.id, label: pt(f.label, 2000), element: { type: "radio_buttons", action_id: "v", options, ...(initial ? { initial_option: initial } : {}) } }];
  }
  const out: KnownBlock[] = [];
  for (let k = 0; k < f.options.length; k += CHUNK) {
    const options = f.options.slice(k, k + CHUNK).map(opt);
    const picked = new Set(f.initial ?? []);
    const initial = options.filter((o) => picked.has(o.value ?? ""));
    out.push({
      ...base,
      block_id: `${f.id}${SEP}${k}`,
      label: pt(k === 0 ? f.label : `${f.label}（续）`),
      element: { type: "checkboxes", action_id: "v", options, ...(initial.length ? { initial_options: initial } : {}) },
    });
  }
  return out;
}

export function renderForm(form: Form): View {
  return {
    type: "modal",
    ...(form.id ? { callback_id: form.id } : {}),
    private_metadata: form.meta ?? "",
    title: pt(form.title, 24),
    ...(form.id && form.submit ? { submit: pt(form.submit, 24) } : {}),
    close: pt(form.close ?? "关闭", 24),
    blocks: form.fields.flatMap(renderField),
  };
}

/** 弹框提交上来的值 → { 字段 id: 值 }；拆开的多选组合回去 */
export function readValues(state: ViewSubmitAction["view"]["state"]["values"]): Values {
  const out: Values = {};
  for (const [bid, block] of Object.entries(state)) {
    const el = block.v;
    if (!el) continue;
    const id = bid.includes(SEP) ? bid.slice(0, bid.indexOf(SEP)) : bid;
    if (el.type === "checkboxes") out[id] = [...((out[id] as string[] | undefined) ?? []), ...(el.selected_options ?? []).map((o) => o.value)];
    else if (el.type === "radio_buttons") out[id] = el.selected_option?.value ?? undefined;
    else out[id] = el.value ?? undefined;
  }
  return out;
}
/** 错误提示要挂在 Slack 的 block 上：拆开的多选挂在第一组 */
function errorKeys(state: ViewSubmitAction["view"]["state"]["values"], errors: Record<string, string>) {
  const out: Record<string, string> = {};
  for (const [id, msg] of Object.entries(errors)) out[state[id] ? id : `${id}${SEP}0`] = msg;
  return out;
}

export function createSlack(): Messenger {
  const app = new App({ token: process.env.SLACK_BOT_TOKEN, appToken: process.env.SLACK_APP_TOKEN, socketMode: true });
  const client = app.client;
  const msg = (m: Msg) => ({ text: m.text, blocks: renderBlocks(m.blocks), unfurl_links: false, unfurl_media: false });

  // 链接按钮也会发事件，只需确认收到
  app.action(/^open_link/, async ({ ack }) => {
    await ack();
  });

  return {
    name: "Slack",
    async userByEmail(email) {
      const r = await client.users.lookupByEmail({ email }).catch(() => undefined);
      const u = r?.user;
      return u?.id ? { id: u.id, name: u.profile?.display_name || u.real_name || undefined } : undefined;
    },
    async userEmail(id) {
      const r = await client.users.info({ user: id }).catch(() => undefined);
      return r?.user?.profile?.email?.toLowerCase() || undefined;
    },
    async listPeople() {
      const out: { name: string; email: string; title: string }[] = [];
      let cursor: string | undefined;
      do {
        const r = await client.users.list({ limit: 200, cursor });
        for (const u of r.members ?? []) {
          const email = u.profile?.email;
          if (u.deleted || u.is_bot || u.is_app_user || !email) continue;
          out.push({ name: u.profile?.real_name || u.real_name || u.name || email, email, title: u.profile?.title ?? "" });
        }
        cursor = r.response_metadata?.next_cursor || undefined;
      } while (cursor);
      return out;
    },
    async dm(userId) {
      const r = await client.conversations.open({ users: userId });
      if (!r.channel?.id) throw new Error("打不开私信");
      return r.channel.id;
    },
    async post(to, m, thread) {
      const r = await client.chat.postMessage({ channel: to, ...msg(m), ...(thread ? { thread_ts: thread.ts } : {}) });
      return { channel: r.channel as string, ts: r.ts as string };
    },
    async update(ref, m) {
      await client.chat.update({ ...ref, ...msg(m) }).catch((err) => console.error("[update]", err?.data ?? err));
    },
    async reply(ref, text) {
      await client.chat.postMessage({ channel: ref.channel, thread_ts: ref.ts, text }).catch((err) => console.error("[reply]", err));
    },
    async sendText(to, text) {
      await client.chat.postMessage({ channel: to, text, unfurl_links: false, unfurl_media: false });
    },
    async uploadImages(to, files, comment, thread) {
      await client.files.uploadV2({
        channel_id: thread?.channel ?? to,
        ...(thread ? { thread_ts: thread.ts } : {}),
        initial_comment: comment,
        file_uploads: files.map((p) => ({ file: p, filename: basename(p) })),
      });
    },
    async permalink(ref) {
      const r = await client.chat.getPermalink({ channel: ref.channel, message_ts: ref.ts });
      return r.permalink;
    },
    async openForm(a, form) {
      if (!a.trigger) throw new Error("没有 trigger_id，打不开弹框");
      await client.views.open({ trigger_id: a.trigger, view: renderForm(form) });
    },
    onAction(action, fn) {
      app.action<BlockAction>(action, async ({ ack, action: act, body }) => {
        await ack();
        const value = act.type === "overflow" ? act.selected_option.value : act.type === "button" ? (act.value ?? "") : "";
        const ref: MsgRef | undefined = body.channel?.id && body.message?.ts ? { channel: body.channel.id, ts: body.message.ts } : undefined;
        const a: ActionCtx = { action: act.action_id, value, user: body.user.id, ref, trigger: body.trigger_id };
        await fn(a);
      });
    },
    onSubmit(form, h: SubmitHandler) {
      app.view<ViewSubmitAction>(form, async ({ ack, view, body }) => {
        const sub = { form, meta: view.private_metadata, values: readValues(view.state.values), user: body.user.id };
        const errors = h.validate?.(sub);
        if (errors && Object.keys(errors).length) {
          await ack({ response_action: "errors", errors: errorKeys(view.state.values, errors) });
          return;
        }
        await ack();
        await h.run(sub);
      });
    },
    onMessage(fn) {
      // 私信里的问题：直接发的回复挂在这条下面；Slack 顶栏代理对话里的挂在对话串里
      app.message(async ({ message }) => {
        const m = message as { text?: string; user?: string; ts?: string; thread_ts?: string; subtype?: string; bot_id?: string; channel?: string; channel_type?: string };
        if (m.channel_type !== "im" || m.subtype || m.bot_id || !m.user || !m.text?.trim() || !m.ts || !m.channel) return;
        const anchor = { channel: m.channel, ts: m.thread_ts ?? m.ts };
        await fn({ user: m.user, text: m.text.trim(), anchor, convo: m.thread_ts ?? m.channel }).catch((err) => console.error("[message]", err));
      });
    },
    async setStatus(m, status) {
      await client.assistant.threads.setStatus({ channel_id: m.anchor.channel, thread_ts: m.anchor.ts, status }).catch(() => undefined);
    },
    async start() {
      await app.start();
    },
  };
}
