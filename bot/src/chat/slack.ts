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

export function renderBlocks(blocks: Block[]): KnownBlock[] {
  return blocks.map((b, bi): KnownBlock => {
    if (b.t === "md") return mdBlock(b.text);
    if (b.t === "ctx") return ctxBlock(b.texts);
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
    async post(to, m) {
      const r = await client.chat.postMessage({ channel: to, ...msg(m) });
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
    async uploadImages(to, files, comment) {
      await client.files.uploadV2({ channel_id: to, initial_comment: comment, file_uploads: files.map((p) => ({ file: p, filename: basename(p) })) });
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
    async start() {
      await app.start();
    },
  };
}
