// 飞书适配器：企业自建应用的机器人，用长连接收卡片回调，不需要公网地址。
// 需要：FEISHU_APP_ID、FEISHU_APP_SECRET；国际版 Lark 设 FEISHU_DOMAIN=lark。
// 消息是卡片（JSON 2.0）。Slack 的弹框在飞书里没有，换成在会话里发一张表单卡片，提交后卡片变成「已提交」。
import * as lark from "@larksuiteoapi/node-sdk";
import { createReadStream } from "node:fs";
import { blockText, type ActionCtx, type Block, type Btn, type Field, type Form, type Incoming, type Messenger, type Msg, type MsgRef, type SubmitHandler, type Values } from "./model";

/** 统一标记 → 飞书卡片 markdown */
export function toLarkMd(t: string): string {
  return t
    .replace(/<@([\w-]+)>/g, "<at id=$1></at>")
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "[$2]($1)")
    .replace(/<(https?:\/\/[^>]+)>/g, "$1")
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1**$2**")
    .replace(/(^|[^~])~([^~\n]+)~(?!~)/g, "$1~~$2~~");
}
const plain = (content: string) => ({ tag: "plain_text", content });
const mdEl = (content: string, small = false) => ({ tag: "markdown", content: toLarkMd(content), ...(small ? { text_size: "notation" } : {}) });

type Value = { k: "act"; a: string; v?: string } | { k: "form"; f: string; m: string; t: string };

function button(b: Btn) {
  const behaviors = b.url
    ? [{ type: "open_url", default_url: b.url }]
    : [{ type: "callback", value: { k: "act", a: b.action, v: b.value ?? "" } satisfies Value }];
  return { tag: "button", text: plain(b.text), type: b.primary ? "primary" : "default", behaviors };
}
function row(elements: object[]) {
  return { tag: "column_set", horizontal_spacing: "8px", columns: elements.map((el) => ({ tag: "column", width: "auto", elements: [el] })) };
}

export function renderBlocks(blocks: Block[]): object[] {
  return blocks.map((b) => {
    if (b.t === "md") return mdEl(b.text);
    if (b.t === "ctx") return mdEl(b.texts.join(" · ") || " ", true);
    // 卡片、表格、列表写成文字（卡片上的链接写成文字链接）
    if (b.t === "card" || b.t === "table" || b.t === "list") return mdEl(blockText(b));
    const els: object[] = b.buttons.map(button);
    if (b.more?.options.length)
      els.push({
        tag: "overflow",
        options: b.more.options.map(([text, value]) => ({ text: plain(text), value })),
        value: { k: "act", a: b.more.action } satisfies Value,
      });
    return row(els);
  });
}

const card = (summary: string, elements: object[], title?: string) => ({
  schema: "2.0",
  config: { update_multi: true, width_mode: "fill", summary: { content: summary.slice(0, 100) } },
  ...(title ? { header: { title: plain(title), template: "blue" } } : {}),
  body: { elements },
});

function renderField(f: Field): object[] {
  if (f.t === "md") return [mdEl(f.text)];
  if (f.t === "ctx") return [mdEl(f.texts.join(" · ") || " ", true)];
  const label = mdEl(`**${f.label}**${f.optional ? "" : " *"}${"hint" in f && f.hint ? `\n${f.hint}` : ""}`);
  const options = f.t === "text" ? [] : f.options.map((o) => ({ text: plain(o.desc ? `${o.text}（${o.desc}）` : o.text), value: o.value }));
  if (f.t === "text")
    return [
      label,
      {
        tag: "input",
        name: f.id,
        required: !f.optional,
        width: "fill",
        ...(f.multiline ? { input_type: "multiline_text", rows: 3, auto_resize: true } : {}),
        ...(f.initial ? { default_value: f.initial } : {}),
        ...(f.placeholder ? { placeholder: plain(f.placeholder) } : {}),
      },
    ];
  if (f.t === "radio")
    return [label, { tag: "select_static", name: f.id, required: !f.optional, width: "fill", options, ...(f.initial ? { initial_option: f.initial } : {}) }];
  return [label, { tag: "multi_select_static", name: f.id, required: !f.optional, width: "fill", options, ...(f.initial?.length ? { selected_values: f.initial } : {}) }];
}

export function renderForm(form: Form): object {
  if (!form.id) return card(form.title, form.fields.flatMap(renderField), form.title);
  const submit = {
    tag: "button",
    name: "submit",
    text: plain(form.submit ?? "提交"),
    type: "primary",
    form_action_type: "submit",
    behaviors: [{ type: "callback", value: { k: "form", f: form.id, m: form.meta ?? "", t: form.title } satisfies Value }],
  };
  return card(form.title, [{ tag: "form", name: "form", elements: [...form.fields.flatMap(renderField), submit] }], form.title);
}
const doneCard = (title: string) => card(title, [mdEl(`✅ 已提交`, true)], title);

/** 飞书接口不报 HTTP 错，靠 code 判断 */
function ok<T extends { code?: number; msg?: string }>(r: T | undefined | null, what: string): T {
  if (!r || (r.code ?? 0) !== 0) throw new Error(`飞书${what}失败：${r?.msg ?? "无返回"}（code ${r?.code}）`);
  return r;
}

export function createFeishu(): Messenger & { handleCard(data: unknown): Promise<unknown> } {
  const appId = process.env.FEISHU_APP_ID ?? "";
  const appSecret = process.env.FEISHU_APP_SECRET ?? "";
  if (!appId || !appSecret) throw new Error("缺少 FEISHU_APP_ID / FEISHU_APP_SECRET");
  const isLark = process.env.FEISHU_DOMAIN === "lark";
  const domain = isLark ? lark.Domain.Lark : lark.Domain.Feishu;
  const client = new lark.Client({ appId, appSecret, domain });
  const actions: { match: string | RegExp; fn: (a: ActionCtx) => Promise<void> }[] = [];
  const forms = new Map<string, SubmitHandler>();
  const idType = (to: string) => (to.startsWith("oc_") ? "chat_id" : to.includes("@") ? "email" : "open_id");
  const later = (what: string, fn: () => Promise<void>) => void fn().catch((err) => console.error(`[feishu] ${what}`, err));

  async function send(to: string, msg_type: string, content: object): Promise<MsgRef> {
    const r = ok(
      await client.im.message.create({ params: { receive_id_type: idType(to) }, data: { receive_id: to, msg_type, content: JSON.stringify(content) } }),
      "发消息",
    );
    return { channel: r.data?.chat_id ?? to, ts: r.data?.message_id ?? "" };
  }
  /** 引用回复：挂在某条消息下面 */
  async function replyTo(ref: MsgRef, msg_type: string, content: object): Promise<MsgRef> {
    const r = ok(await client.im.message.reply({ path: { message_id: ref.ts }, data: { msg_type, content: JSON.stringify(content) } }), "回复");
    return { channel: r.data?.chat_id ?? ref.channel, ts: r.data?.message_id ?? "" };
  }

  let messageFn: ((m: Incoming) => Promise<void>) | undefined;
  /** 单聊里收到的文字消息（Tog 代理对话）；群聊、非文字、机器人自己的都不收 */
  async function onMessage(data: any) {
    const ev = data?.event ?? data;
    const msg = ev?.message;
    if (!messageFn || msg?.chat_type !== "p2p" || msg?.message_type !== "text" || ev?.sender?.sender_type !== "user") return;
    let text = "";
    try {
      text = String(JSON.parse(msg.content ?? "{}").text ?? "").trim();
    } catch {}
    const user = ev?.sender?.sender_id?.open_id;
    if (!text || !user || !msg.message_id) return;
    const anchor = { channel: msg.chat_id ?? user, ts: msg.message_id };
    later("收消息", () => messageFn!({ user, text, anchor, convo: msg.chat_id ?? user }));
  }

  /** 卡片按钮、「⋯」、表单提交都走这里；要在 3 秒内回应，所以真正的处理放到后台 */
  async function onCard(data: any) {
    const ev = data?.event ?? data;
    const act = ev?.action ?? {};
    const v = (act.value ?? {}) as Partial<Value>;
    const user = ev?.operator?.open_id ?? "";
    const c = ev?.context ?? ev;
    const ref: MsgRef | undefined = c?.open_message_id ? { channel: c.open_chat_id ?? user, ts: c.open_message_id } : undefined;
    if (v.k === "act" && v.a) {
      const h = actions.find((x) => (typeof x.match === "string" ? x.match === v.a : x.match.test(v.a!)));
      if (!h) return { toast: { type: "info", content: "这个按钮已经失效了" } };
      const a: ActionCtx = { action: v.a, value: act.option ?? v.v ?? "", user, ref };
      later(v.a, () => h.fn(a));
      return { toast: { type: "info", content: "收到，处理中" } };
    }
    if (v.k === "form" && v.f) {
      const h = forms.get(v.f);
      if (!h) return { toast: { type: "info", content: "这张表单已经失效了" } };
      const sub = { form: v.f, meta: v.m ?? "", values: (act.form_value ?? {}) as Values, user };
      const errors = h.validate?.(sub);
      if (errors && Object.keys(errors).length) return { toast: { type: "error", content: Object.values(errors)[0] } };
      later(v.f, () => h.run(sub));
      return { toast: { type: "success", content: "已提交" }, card: { type: "raw", data: doneCard(v.t ?? "表单") } };
    }
    return undefined;
  }

  return {
    /** 测试用：直接喂一条卡片回调 */
    handleCard: onCard,
    name: isLark ? "Lark" : "飞书",
    async userByEmail(email) {
      const r = await client.contact.user.batchGetId({ params: { user_id_type: "open_id" }, data: { emails: [email] } }).catch(() => undefined);
      const id = r?.data?.user_list?.find((u) => u.user_id)?.user_id;
      if (!id) return undefined;
      const u = await client.contact.user.get({ path: { user_id: id }, params: { user_id_type: "open_id" } }).catch(() => undefined);
      return { id, name: u?.data?.user?.name ?? undefined };
    },
    async userEmail(id) {
      const u = await client.contact.user.get({ path: { user_id: id }, params: { user_id_type: "open_id" } }).catch(() => undefined);
      return u?.data?.user?.email?.toLowerCase() || undefined;
    },
    async listPeople() {
      // 按部门遍历通讯录（需要通讯录部门、用户基本信息和邮箱的读权限，见 docs/feishu-setup.md）；拿不到就返回空，转交时手填邮箱
      const out: { name: string; email: string; title: string }[] = [];
      try {
        const depts = ["0"];
        for await (const page of await client.contact.department.childrenWithIterator({ path: { department_id: "0" }, params: { fetch_child: true, page_size: 50 } }))
          for (const d of page?.items ?? []) if (d.open_department_id) depts.push(d.open_department_id);
        const seen = new Set<string>();
        for (const dep of depts)
          for await (const page of await client.contact.user.findByDepartmentWithIterator({ params: { department_id: dep, page_size: 50 } }))
            for (const u of page?.items ?? []) {
              if (!u.email || seen.has(u.email)) continue;
              seen.add(u.email);
              out.push({ name: u.name ?? u.email, email: u.email, title: u.job_title ?? "" });
            }
      } catch (err) {
        console.error("[feishu] 读通讯录失败，转交时只能手填邮箱", err);
      }
      return out;
    },
    async dm(userId) {
      // 飞书直接按 open_id 发私聊，不用先开会话
      return userId;
    },
    async post(to, m, thread) {
      const c = card(m.text, renderBlocks(m.blocks));
      return thread ? replyTo(thread, "interactive", c) : send(to, "interactive", c);
    },
    async update(ref, m) {
      await client.im.message
        .patch({ path: { message_id: ref.ts }, data: { content: JSON.stringify(card(m.text, renderBlocks(m.blocks))) } })
        .then((r) => ok(r, "更新消息"))
        .catch((err) => console.error("[update]", err));
    },
    async reply(ref, text) {
      await client.im.message
        .reply({ path: { message_id: ref.ts }, data: { msg_type: "text", content: JSON.stringify({ text }) } })
        .then((r) => ok(r, "回复"))
        .catch((err) => console.error("[reply]", err));
    },
    async sendText(to, text) {
      await send(to, "text", { text });
    },
    async uploadImages(to, files, comment, thread) {
      const keys: string[] = [];
      for (const f of files) {
        const r: any = await client.im.image.create({ data: { image_type: "message", image: createReadStream(f) } });
        const key = r?.image_key ?? r?.data?.image_key;
        if (!key) throw new Error(`截图上传失败：${f}`);
        keys.push(key);
      }
      const c = card(comment, [mdEl(comment), ...keys.map((img_key) => ({ tag: "img", img_key, alt: plain(comment) }))]);
      if (thread) await replyTo(thread, "interactive", c);
      else await send(to, "interactive", c);
    },
    async permalink(ref) {
      // 飞书没有单条消息的链接，给会话的链接
      return `https://applink.${isLark ? "larksuite.com" : "feishu.cn"}/client/chat/open?openChatId=${ref.channel}`;
    },
    async openForm(a, form) {
      await send(a.ref?.channel ?? a.user, "interactive", renderForm(form));
    },
    onMessage(fn) {
      messageFn = fn;
    },
    async setStatus() {
      // 飞书没有「正在输入」这类状态，什么都不做
    },
    onAction(match, fn) {
      actions.push({ match, fn });
    },
    onSubmit(form, h) {
      forms.set(form, h);
    },
    async start() {
      const dispatcher = new lark.EventDispatcher({}).register({ "card.action.trigger": onCard, "im.message.receive_v1": onMessage } as any);
      const ws = new lark.WSClient({ appId, appSecret, domain, loggerLevel: lark.LoggerLevel.warn });
      await ws.start({ eventDispatcher: dispatcher });
    },
  };
}
